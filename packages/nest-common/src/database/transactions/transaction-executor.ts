import type { Histogram } from '@opentelemetry/api';
import type { Pool, PoolClient } from 'pg';

import { ORGANIZATION_SETTING, SYSTEM_ACCESS_SETTING } from '../policies/organization-policy.js';
import { runInTransactionContext } from './transaction-context.js';
import type {
  DatabaseSchema,
  TransactionKind,
  TransactionOptions,
  TransactionScope,
} from './transaction-contracts.js';
import { CLOSED_SCOPE_MESSAGE, createTransactionDatabase } from './transaction-database.js';
import { transactionMetrics } from './transaction-metrics.js';

/**
 * Constant BEGIN_STATEMENTS
 *
 * @description
 * Maps requested isolation levels to fixed SQL, so the caller never assembles isolation clauses.
 *
 * @type {Readonly<Record<'default' | NonNullable<TransactionOptions['isolationLevel']>, string>>}
 */
const BEGIN_STATEMENTS: Readonly<
  Record<'default' | NonNullable<TransactionOptions['isolationLevel']>, string>
> = {
  default: 'BEGIN',
  'read committed': 'BEGIN ISOLATION LEVEL READ COMMITTED',
  'repeatable read': 'BEGIN ISOLATION LEVEL REPEATABLE READ',
  serializable: 'BEGIN ISOLATION LEVEL SERIALIZABLE',
};

/**
 * Class TransactionAbortedError
 *
 * @description
 * PostgreSQL answered COMMIT with a rollback because the transaction was already aborted.
 */
export class TransactionAbortedError extends Error {
  // #region Constructor
  /**
   * Constructor
   *
   * @description
   * Reports the unexpected rollback to callers of the runner.
   *
   * @constructor
   */
  public constructor() {
    super(
      'The transaction was rolled back at commit: a statement failed inside it and its error was not propagated.',
    );
    this.name = 'TransactionAbortedError';
  }
  // #endregion
}

/**
 * Type TransactionConnectionPhase
 *
 * @description
 * Point of a transaction attempt at which its connection failed. `before-commit`: the runner had
 * not sent `COMMIT`, so PostgreSQL did not commit the attempt. `commit-sent`: `COMMIT` was sent
 * and the runner had processed no reply to it, so the outcome is unknown.
 *
 * @type {'before-commit' | 'commit-sent'}
 */
export type TransactionConnectionPhase = 'before-commit' | 'commit-sent';

/**
 * Class TransactionConnectionLostError
 *
 * @description
 * Records the first error the PostgreSQL client emitted while a runner held it in a transaction:
 * usually the backend's fatal error (for example SQLSTATE `25P03` after
 * `idle_in_transaction_session_timeout`, or `57P01` after a termination), or the socket failure.
 * The runner never throws it directly: it appends it to the cause chain of the error the attempt
 * rejects with, and keeps that error's class and message.
 */
export class TransactionConnectionLostError extends Error {
  // #region Properties
  /**
   * Property phase
   *
   * @description
   * Whether the connection failed before the runner sent `COMMIT` or after.
   *
   * @type {TransactionConnectionPhase}
   * @readonly
   */
  public readonly phase: TransactionConnectionPhase;
  // #endregion

  // #region Constructor
  /**
   * Constructor
   *
   * @description
   * Wraps the error the client emitted, kept as `cause` with its SQLSTATE `code` intact.
   *
   * @param {TransactionConnectionPhase} phase - Point of the attempt at which the connection failed.
   * @param {unknown} cause - First error the client emitted during the attempt.
   * @constructor
   */
  public constructor(phase: TransactionConnectionPhase, cause: unknown) {
    super(
      phase === 'before-commit'
        ? 'The database connection failed before COMMIT was sent: the transaction was not committed.'
        : 'The database connection failed after COMMIT was sent: the outcome of the transaction is unknown.',
      { cause },
    );
    this.name = 'TransactionConnectionLostError';
    this.phase = phase;
  }
  // #endregion
}

/**
 * Function attachConnectionLoss
 *
 * @description
 * Appends the connection loss at the end of the cause chain of an attempt's rejection, so callers
 * keep the error they catch today and can still find the backend error. The rejection is left as
 * is when its chain already holds the emitted error or a connection loss, ends with a non-object
 * cause or a cycle, or when its last link is not an extensible object.
 *
 * @param {unknown} rejection - Error the work, the commit or the runner rejects the attempt with.
 * @param {TransactionConnectionLostError} loss - Connection loss recorded during the attempt.
 */
function attachConnectionLoss(rejection: unknown, loss: TransactionConnectionLostError): void {
  const seen: Set<object> = new Set<object>();
  let last: object | undefined;
  let current: unknown = rejection;
  while (typeof current === 'object' && current !== null) {
    if (
      seen.has(current) ||
      current === loss.cause ||
      current instanceof TransactionConnectionLostError
    ) {
      return;
    }
    seen.add(current);
    last = current;
    current = 'cause' in current ? current.cause : undefined;
  }
  if (last === undefined || current !== undefined || !Object.isExtensible(last)) {
    return;
  }
  // Same attributes as the `cause` that the Error constructor defines.
  Reflect.defineProperty(last, 'cause', {
    value: loss,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

/**
 * Function acquireConnection
 *
 * @description
 * Checks out a PostgreSQL connection and records the elapsed time even if checkout fails.
 *
 * @param {Pool} pool - PostgreSQL pool that owns the checked-out connection.
 * @param {TransactionKind} kind - Tenant or system transaction kind, also recorded on transaction metrics.
 * @param {Histogram} poolAcquireDuration - Histogram used to record checkout duration in milliseconds.
 * @returns {Promise<PoolClient>} A checked-out client that the transaction executor must release.
 */
async function acquireConnection(
  pool: Pool,
  kind: TransactionKind,
  poolAcquireDuration: Histogram,
): Promise<PoolClient> {
  const started: number = performance.now();
  let outcome: 'success' | 'error' = 'error';
  try {
    const connection: PoolClient = await pool.connect();
    outcome = 'success';
    return connection;
  } finally {
    poolAcquireDuration.record(performance.now() - started, { kind, outcome });
  }
}

/**
 * Function executeTransaction
 *
 * @description
 * Acquires a connection, sets its transaction-local RLS parameters, and runs the callback.
 * Invalidates the scope before commit or rollback and discards a connection that failed. When the
 * client emitted an error during the attempt, the rejection's cause chain ends with a
 * `TransactionConnectionLostError` holding the first such error and the phase it occurred in.
 *
 * @param {Pool} pool - PostgreSQL pool that owns the checked-out connection.
 * @param {TSchema | undefined} schema - Optional Drizzle schema for the scoped database.
 * @param {TransactionKind} kind - Tenant or system transaction kind, also recorded on transaction metrics.
 * @param {string | null} organizationId - Organization whose data is scoped, or null for system work.
 * @param {(scope: TransactionScope<TSchema>) => Promise<TResult>} work - Callback that runs with the checked-out transaction scope.
 * @param {TransactionOptions} options - Isolation and read-only requirements for the transaction.
 * @returns {Promise<TResult>} The callback result after commit, or a rejection after rollback.
 */
export async function executeTransaction<TSchema extends DatabaseSchema, TResult>(
  pool: Pool,
  schema: TSchema | undefined,
  kind: TransactionKind,
  organizationId: string | null,
  work: (scope: TransactionScope<TSchema>) => Promise<TResult>,
  options: TransactionOptions,
): Promise<TResult> {
  const { poolAcquireDuration, transactionDuration } = transactionMetrics();
  const connection: PoolClient = await acquireConnection(pool, kind, poolAcquireDuration);
  const started: number = performance.now();
  let open: boolean = true;
  let broken: boolean = false;
  let commitSent: boolean = false;
  let loss: TransactionConnectionLostError | undefined;
  let outcome: 'success' | 'error' = 'error';
  // The pool removes its own error listener while a connection is checked out. A backend error
  // that arrives between statements is only emitted here, and every later query then rejects with
  // a generic error: keep the first one so the rejection can carry it.
  const onConnectionError: (error: unknown) => void = (error: unknown): void => {
    broken = true;
    loss ??= new TransactionConnectionLostError(
      commitSent ? 'commit-sent' : 'before-commit',
      error,
    );
  };
  connection.on('error', onConnectionError);
  try {
    await connection.query(
      BEGIN_STATEMENTS[options.isolationLevel ?? 'default'] +
        (options.readOnly === true ? ' READ ONLY' : ''),
    );
    await connection.query('select set_config($1, $2, true), set_config($3, $4, true)', [
      ORGANIZATION_SETTING,
      organizationId ?? '',
      SYSTEM_ACCESS_SETTING,
      kind === 'system' ? 'on' : 'off',
    ]);
    const isOpen: () => boolean = (): boolean => open;
    const scope: TransactionScope<TSchema> = Object.freeze({
      db: createTransactionDatabase(connection, schema, isOpen),
      client: {
        query: (text: string, values?: unknown[]): Promise<{ rows: unknown[] }> =>
          open ? connection.query(text, values) : Promise.reject(new Error(CLOSED_SCOPE_MESSAGE)),
      },
      kind,
      organizationId,
    });
    const result: TResult = await runInTransactionContext(
      scope,
      { pool, schema },
      options,
      isOpen,
      work,
    );
    open = false;
    commitSent = true;
    const committed: { command: string } = await connection.query('COMMIT');
    if (committed.command === 'ROLLBACK') {
      throw new TransactionAbortedError();
    }
    outcome = 'success';
    return result;
  } catch (error) {
    open = false;
    try {
      await connection.query('ROLLBACK');
    } catch {
      broken = true;
    }
    if (loss !== undefined) {
      attachConnectionLoss(error, loss);
    }
    throw error;
  } finally {
    connection.removeListener('error', onConnectionError);
    connection.release(broken);
    transactionDuration.record(performance.now() - started, { kind, outcome });
  }
}
