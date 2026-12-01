import { DiscardPolicy, RetentionPolicy, StorageType, type StreamInfo } from '@nats-io/jetstream';
import { describe, expect, it } from 'vitest';

import { consumerAdvisorySubjects, isConsumerAdvisoryStream } from './consumer-advisory-stream.js';

/**
 * Constant PREFIX
 *
 * @description
 * Common prefix of the native consumer advisory subjects.
 *
 * @type {string}
 */
const PREFIX: string = '$JS.EVENT.ADVISORY.CONSUMER';

/**
 * Function advisorySubjects
 *
 * @description
 * Lists both terminal advisory subjects of each durable of the event stream.
 *
 * @param {string} eventStream - Stream of the monitored consumers.
 * @param {readonly string[]} durables - Durable names.
 * @returns {string[]} The captured subjects, in declaration order.
 */
function advisorySubjects(eventStream: string, durables: readonly string[]): string[] {
  return durables.flatMap((durable: string): string[] => [
    `${PREFIX}.MAX_DELIVERIES.${eventStream}.${durable}`,
    `${PREFIX}.MSG_TERMINATED.${eventStream}.${durable}`,
  ]);
}

/**
 * Function latchInfo
 *
 * @description
 * Builds latch metadata with the required configuration and the given subjects.
 *
 * @param {readonly string[]} subjects - Subjects captured by the latch.
 * @returns {StreamInfo} Stream metadata for the test.
 */
function latchInfo(subjects: readonly string[]): StreamInfo {
  return {
    config: {
      name: 'LATCH',
      subjects: [...subjects],
      storage: StorageType.File,
      retention: RetentionPolicy.Limits,
      discard: DiscardPolicy.Old,
      max_msgs: 1,
      max_age: 0,
      max_bytes: -1,
      max_msg_size: -1,
      max_msgs_per_subject: -1,
    },
    created: '2026-11-25T10:00:00Z',
    state: { messages: 0, last_seq: 0 },
  } as StreamInfo;
}

/**
 * Constant EXPECTED
 *
 * @description
 * Subjects of the single durable the checking replica gates on.
 *
 * @type {ReadonlySet<string>}
 */
const EXPECTED: ReadonlySet<string> =
  consumerAdvisorySubjects('LATCH', 'EVENTS', ['service__handler']) ?? new Set();

describe('consumer advisory stream subject match', () => {
  it('keeps the exact match by default and refuses a superset', () => {
    const exact = latchInfo(advisorySubjects('EVENTS', ['service__handler']));
    const superset = latchInfo(advisorySubjects('EVENTS', ['service__handler', 'service__other']));
    expect([...EXPECTED]).toEqual(advisorySubjects('EVENTS', ['service__handler']));
    expect(isConsumerAdvisoryStream(exact, 'LATCH', EXPECTED, 'EVENTS')).toBe(true);
    expect(isConsumerAdvisoryStream(exact, 'LATCH', EXPECTED, 'EVENTS', 'exact')).toBe(true);
    expect(isConsumerAdvisoryStream(superset, 'LATCH', EXPECTED, 'EVENTS')).toBe(false);
    expect(
      isConsumerAdvisoryStream(
        latchInfo(advisorySubjects('EVENTS', ['service__handler']).slice(1)),
        'LATCH',
        EXPECTED,
        'EVENTS',
      ),
    ).toBe(false);
  });

  it('accepts the exact set and a superset of terminal advisories of the same event stream under covers', () => {
    const exact = latchInfo(advisorySubjects('EVENTS', ['service__handler']));
    const superset = latchInfo([
      ...advisorySubjects('EVENTS', ['service__other']),
      ...advisorySubjects('EVENTS', ['service__handler']),
      `${PREFIX}.MSG_TERMINATED.EVENTS.other-service__projection`,
    ]);
    expect(isConsumerAdvisoryStream(exact, 'LATCH', EXPECTED, 'EVENTS', 'covers')).toBe(true);
    expect(isConsumerAdvisoryStream(superset, 'LATCH', EXPECTED, 'EVENTS', 'covers')).toBe(true);
  });

  it('refuses a latch missing an expected subject under covers', () => {
    expect(
      isConsumerAdvisoryStream(
        latchInfo([
          `${PREFIX}.MAX_DELIVERIES.EVENTS.service__handler`,
          ...advisorySubjects('EVENTS', ['service__other']),
        ]),
        'LATCH',
        EXPECTED,
        'EVENTS',
        'covers',
      ),
    ).toBe(false);
  });

  it.each([
    ['a duplicate subject', `${PREFIX}.MAX_DELIVERIES.EVENTS.service__handler`],
    ['a durable wildcard', `${PREFIX}.MAX_DELIVERIES.EVENTS.*`],
    ['a full wildcard', `${PREFIX}.MAX_DELIVERIES.EVENTS.>`],
    ['an advisory wildcard', `${PREFIX}.*.EVENTS.service__other`],
    ['a deeper subject', `${PREFIX}.MAX_DELIVERIES.EVENTS.service__handler.extra`],
    ['an empty durable', `${PREFIX}.MAX_DELIVERIES.EVENTS.`],
    ['another event stream', `${PREFIX}.MAX_DELIVERIES.EVENTS_RESTRICTED.service__handler`],
    ['another advisory', `${PREFIX}.DELETED.EVENTS.service__handler`],
    ['a non-advisory subject', 'evt.task.updated.v1'],
  ])('refuses a latch that also captures %s under covers', (_case, extra) => {
    const subjects = [...advisorySubjects('EVENTS', ['service__handler']), extra];
    expect(
      isConsumerAdvisoryStream(latchInfo(subjects), 'LATCH', EXPECTED, 'EVENTS', 'covers'),
    ).toBe(false);
  });

  it('bounds a covered latch to 64 durables', () => {
    const durables = (count: number): string[] =>
      Array.from({ length: count }, (_value: unknown, index: number): string =>
        index === 0 ? 'service__handler' : `service__handler-${String(index)}`,
      );
    const largest = advisorySubjects('EVENTS', durables(64));
    expect(
      isConsumerAdvisoryStream(latchInfo(largest), 'LATCH', EXPECTED, 'EVENTS', 'covers'),
    ).toBe(true);
    expect(
      isConsumerAdvisoryStream(
        latchInfo([...largest, `${PREFIX}.MAX_DELIVERIES.EVENTS.service__handler-64`]),
        'LATCH',
        EXPECTED,
        'EVENTS',
        'covers',
      ),
    ).toBe(false);
  });

  it('keeps every latch setting required under covers', () => {
    const info = latchInfo(advisorySubjects('EVENTS', ['service__handler', 'service__other']));
    info.config.max_msgs = 2;
    expect(isConsumerAdvisoryStream(info, 'LATCH', EXPECTED, 'EVENTS', 'covers')).toBe(false);
    const sourced = latchInfo(advisorySubjects('EVENTS', ['service__handler']));
    sourced.config.sources = [{ name: 'OTHER' }];
    expect(isConsumerAdvisoryStream(sourced, 'LATCH', EXPECTED, 'EVENTS', 'covers')).toBe(false);
    expect(
      isConsumerAdvisoryStream(
        latchInfo(advisorySubjects('EVENTS', ['service__handler'])),
        'OTHER_LATCH',
        EXPECTED,
        'EVENTS',
        'covers',
      ),
    ).toBe(false);
  });

  it('applies the exact match for an unknown subject match', () => {
    expect(
      isConsumerAdvisoryStream(
        latchInfo(advisorySubjects('EVENTS', ['service__handler', 'service__other'])),
        'LATCH',
        EXPECTED,
        'EVENTS',
        'subset' as 'covers',
      ),
    ).toBe(false);
  });
});
