import { EventEmitter } from 'node:events';

import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';

import { SystemTransactionRunner } from './system-transaction-runner.js';
import type { TransactionScope } from './transaction-contracts.js';
import { TransactionConnectionLostError } from './transaction-executor.js';

/**
 * Interface FakeConnection
 *
 * @description
 * Checked-out client double that emits connection errors as node-postgres does and refuses every
 * query once it has emitted one.
 */
interface FakeConnection extends EventEmitter {
  // #region Properties
  /**
   * Property statements
   *
   * @description
   * Statements the runner sent, in order.
   *
   * @type {string[]}
   * @readonly
   */
  readonly statements: string[];

  /**
   * Property release
   *
   * @description
   * Spy on the release of the connection to the pool.
   *
   * @type {ReturnType<typeof vi.fn>}
   * @readonly
   */
  readonly release: ReturnType<typeof vi.fn>;
  // #endregion

  // #region Methods
  /**
   * Method query
   *
   * @description
   * Resolves like PostgreSQL, rejects with `onQuery`'s error, or rejects generically after an
   * emitted error.
   *
   * @param {string} statement - Statement sent by the runner or the work.
   * @returns {Promise<{ command: string; rows: unknown[] }>} Result of the statement.
   */
  query(statement: string): Promise<{ command: string; rows: unknown[] }>;
  // #endregion
}

/**
 * Function fakeConnection
 *
 * @description
 * Creates a connection whose statements can fail through `onQuery`, and a pool that checks it out.
 *
 * @param {(statement: string, connection: FakeConnection) => Error | undefined} onQuery - Returns the error a statement rejects with, if any.
 * @returns {{ connection: FakeConnection; pool: Pool; connect: ReturnType<typeof vi.fn> }} Connection, pool and checkout spy.
 */
function fakeConnection(
  onQuery: (statement: string, connection: FakeConnection) => Error | undefined = () => undefined,
): { connection: FakeConnection; pool: Pool; connect: ReturnType<typeof vi.fn> } {
  let failed: boolean = false;
  const statements: string[] = [];
  const connection: FakeConnection = Object.assign(new EventEmitter(), {
    statements,
    release: vi.fn(),
    query(statement: string): Promise<{ command: string; rows: unknown[] }> {
      statements.push(statement);
      if (failed) {
        return Promise.reject(
          new Error('Client has encountered a connection error and is not queryable'),
        );
      }
      const error: Error | undefined = onQuery(statement, connection);
      return error === undefined
        ? Promise.resolve({ command: statement, rows: [] })
        : Promise.reject(error);
    },
  });
  connection.on('error', () => {
    failed = true;
  });
  const connect = vi.fn(() => Promise.resolve(connection));
  return { connection, pool: { connect } as unknown as Pool, connect };
}

/**
 * Function backendError
 *
 * @description
 * Builds an error shaped like the `DatabaseError` node-postgres emits for a fatal backend message.
 *
 * @param {string} code - SQLSTATE of the backend message.
 * @param {string} message - Text of the backend message.
 * @returns {Error & { code: string; severity: string }} The backend error.
 */
function backendError(code: string, message: string): Error & { code: string; severity: string } {
  return Object.assign(new Error(message), { code, severity: 'FATAL' });
}

/**
 * Function causes
 *
 * @description
 * Lists an error and every link of its cause chain.
 *
 * @param {unknown} error - Error to walk.
 * @returns {unknown[]} The error followed by its causes.
 */
function causes(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  while (typeof current === 'object' && current !== null && !chain.includes(current)) {
    chain.push(current);
    current = 'cause' in current ? current.cause : undefined;
  }
  return chain;
}

describe('transaction connection loss', () => {
  it('keeps the first backend error emitted between statements in the cause of the next rejection', async () => {
    const { connection, pool, connect } = fakeConnection();
    const idle = backendError('25P03', 'terminating connection due to idle-in-transaction timeout');

    const rejection: unknown = await new SystemTransactionRunner(pool)
      .run(async (scope: TransactionScope) => {
        await scope.client.query('select 1');
        connection.emit('error', idle);
        connection.emit('error', new Error('Connection terminated unexpectedly'));
        await scope.client.query('select 2');
      })
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toBe(
      'Client has encountered a connection error and is not queryable',
    );
    const loss: unknown = (rejection as Error).cause;
    expect(loss).toBeInstanceOf(TransactionConnectionLostError);
    expect(loss).toMatchObject({ name: 'TransactionConnectionLostError', phase: 'before-commit' });
    expect((loss as Error).cause).toBe(idle);
    expect((loss as TransactionConnectionLostError).connectionError).toBe(idle);
    expect(causes(rejection)).toContainEqual(expect.objectContaining({ code: '25P03' }));
    expect(connection.release).toHaveBeenCalledExactlyOnceWith(true);
    expect(connect).toHaveBeenCalledOnce();
    expect(connection.statements.at(-1)).toBe('ROLLBACK');
  });

  it('appends the loss after the existing causes of a wrapped rejection', async () => {
    const { connection, pool } = fakeConnection();
    const terminated = backendError('57P01', 'terminating connection due to administrator command');
    const driver = new Error('Client has encountered a connection error and is not queryable');
    const wrapper = new Error('Failed query: select 2', { cause: driver });

    const rejection: unknown = await new SystemTransactionRunner(pool)
      .run(() => {
        connection.emit('error', terminated);
        return Promise.reject(wrapper);
      })
      .catch((error: unknown) => error);

    expect(rejection).toBe(wrapper);
    expect(causes(rejection)).toEqual([
      wrapper,
      driver,
      expect.any(TransactionConnectionLostError),
      terminated,
    ]);
  });

  it('adds the phase without a cycle when a wrapped query rejects with the emitted error', async () => {
    const terminated = backendError('57P01', 'terminating connection due to administrator command');
    const { pool } = fakeConnection((statement, connection) => {
      if (statement !== 'select 2') return undefined;
      connection.emit('error', terminated);
      return new Error('Failed query: select 2', { cause: terminated });
    });

    const rejection: unknown = await new SystemTransactionRunner(pool)
      .run(async (scope: TransactionScope) => {
        await scope.client.query('select 2');
      })
      .catch((error: unknown) => error);

    const chain: unknown[] = causes(rejection);
    expect(chain).toEqual([
      expect.any(Error),
      terminated,
      expect.any(TransactionConnectionLostError),
    ]);
    expect(chain[2]).toMatchObject({ phase: 'before-commit', connectionError: terminated });
    expect((chain[2] as Error).cause).toBeUndefined();
  });

  it('reaches the before-commit phase when the active query rejects with the emitted socket error', async () => {
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const { pool } = fakeConnection((statement, connection) => {
      if (statement !== 'select 2') return undefined;
      connection.emit('error', reset);
      return reset;
    });

    const rejection: unknown = await new SystemTransactionRunner(pool)
      .run(async (scope: TransactionScope) => {
        await scope.client.query('select 2');
      })
      .catch((error: unknown) => error);

    expect(rejection).toBe(reset);
    expect(reset.cause).toBeInstanceOf(TransactionConnectionLostError);
    expect(reset.cause).toMatchObject({ phase: 'before-commit', connectionError: reset });
    expect((reset.cause as Error).cause).toBeUndefined();
  });

  it('reaches the commit-sent phase when the in-flight COMMIT rejects with the emitted socket error', async () => {
    const lost = new Error('Connection terminated unexpectedly');
    const { pool } = fakeConnection((statement, connection) => {
      if (statement !== 'COMMIT') return undefined;
      connection.emit('error', lost);
      return lost;
    });

    const rejection: unknown = await new SystemTransactionRunner(pool)
      .run(() => Promise.resolve('done'))
      .catch((error: unknown) => error);

    expect(rejection).toBe(lost);
    const links: unknown[] = [];
    for (
      let link: unknown = rejection;
      link instanceof Error && links.length < 10;
      link = link.cause
    ) {
      links.push(link);
    }
    expect(links).toEqual([lost, expect.any(TransactionConnectionLostError)]);
    expect(links[1]).toMatchObject({ phase: 'commit-sent', connectionError: lost });
  });

  it('keeps a distinct emitted error as the cause of a commit-sent loss', async () => {
    const reset = backendError('57P01', 'terminating connection due to administrator command');
    const { pool: other } = fakeConnection((statement, connection) => {
      if (statement !== 'COMMIT') return undefined;
      connection.emit('error', reset);
      return new Error('Connection terminated unexpectedly');
    });
    const unknown: unknown = await new SystemTransactionRunner(other)
      .run(() => Promise.resolve('done'))
      .catch((error: unknown) => error);

    expect((unknown as Error).cause).toMatchObject({ phase: 'commit-sent', cause: reset });
  });

  it('does not touch a rejection when the connection emitted no error', async () => {
    const { pool } = fakeConnection();
    const error = new Error('work failed');

    await expect(new SystemTransactionRunner(pool).run(() => Promise.reject(error))).rejects.toBe(
      error,
    );
    expect(error.cause).toBeUndefined();
  });
});
