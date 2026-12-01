import { DiscardPolicy, RetentionPolicy, StorageType, type StreamInfo } from '@nats-io/jetstream';

/**
 * Constant TOKEN
 *
 * @description
 * Limits management subjects and native advisory components to one bounded NATS token each.
 *
 * @type {RegExp}
 */
const TOKEN: RegExp = /^[A-Za-z0-9_-]{1,128}$/u;

/**
 * Constant MAX_DURABLES
 *
 * @description
 * Bounds the exact advisory subject set for a single guard.
 *
 * @type {number}
 */
const MAX_DURABLES: number = 32;

/**
 * Constant MAX_DURABLES_IN_ADVISORY_STREAM
 *
 * @description
 * Bounds the durables a shared latch may capture under the `covers` match, so a latch with at
 * most twice this many subjects is checked in bounded time.
 *
 * @type {number}
 */
const MAX_DURABLES_IN_ADVISORY_STREAM: number = 64;

/**
 * Constant TERMINAL_ADVISORY_KINDS
 *
 * @description
 * The native terminal consumer advisories a latch may capture.
 *
 * @type {readonly string[]}
 */
const TERMINAL_ADVISORY_KINDS: readonly string[] = ['MAX_DELIVERIES', 'MSG_TERMINATED'];

/**
 * Type ConsumerAdvisorySubjectMatch
 *
 * @description
 * How the subjects of the advisory latch must relate to the configured durables. `exact`, the
 * default, requires exactly the two terminal advisory subjects of each configured durable.
 * `covers` requires those subjects and also accepts the exact terminal advisory subjects of other
 * durables of the same event stream, so replicas gating on different durable sets can share one
 * latch during a rolling deploy.
 *
 * @type {'exact' | 'covers'}
 */
export type ConsumerAdvisorySubjectMatch = 'exact' | 'covers';

/**
 * Function consumerAdvisorySubjects
 *
 * @description
 * Derives the only admissible subjects from a trusted stream and its configured durables.
 *
 * @param {string} advisoryStream - The operator-provisioned stream to read.
 * @param {string} eventStream - The stream of the monitored consumers.
 * @param {readonly string[]} durables - Exact JetStream durable names, including the service prefix.
 * @returns {ReadonlySet<string> | undefined} The exact terminal advisories, or undefined for invalid input.
 */
export function consumerAdvisorySubjects(
  advisoryStream: string,
  eventStream: string,
  durables: readonly string[],
): ReadonlySet<string> | undefined {
  if (
    !TOKEN.test(advisoryStream) ||
    !TOKEN.test(eventStream) ||
    advisoryStream === eventStream ||
    durables.length === 0 ||
    durables.length > MAX_DURABLES ||
    !durables.every((durable: string): boolean => TOKEN.test(durable)) ||
    new Set(durables).size !== durables.length
  ) {
    return undefined;
  }

  return new Set(
    durables.flatMap((durable: string): string[] =>
      TERMINAL_ADVISORY_KINDS.map(
        (kind: string): string => `$JS.EVENT.ADVISORY.CONSUMER.${kind}.${eventStream}.${durable}`,
      ),
    ),
  );
}

/**
 * Function isTerminalAdvisorySubject
 *
 * @description
 * Accepts only a literal native terminal advisory subject of one durable of the event stream.
 * The durable token excludes `.`, `*` and `>`, so a wildcard or a deeper subject is refused.
 *
 * @param {string} subject - A subject captured by the latch.
 * @param {string} eventStream - The stream of the monitored consumers.
 * @returns {boolean} Whether the subject is one terminal advisory of one durable of that stream.
 */
function isTerminalAdvisorySubject(subject: string, eventStream: string): boolean {
  return TERMINAL_ADVISORY_KINDS.some((kind: string): boolean => {
    const prefix: string = `$JS.EVENT.ADVISORY.CONSUMER.${kind}.${eventStream}.`;
    return subject.startsWith(prefix) && TOKEN.test(subject.slice(prefix.length));
  });
}

/**
 * Function hasLatchSubjects
 *
 * @description
 * Compares the captured subjects with the expected ones. `exact` requires set equality.
 * `covers` requires every expected subject, no duplicate, at most two subjects for each of the
 * durables a shared latch may capture, and only terminal advisory subjects of the event stream.
 * Any other value, such as one from an untyped caller, applies the stricter `exact` match.
 *
 * @param {readonly string[]} captured - Subjects of the stream configuration.
 * @param {ReadonlySet<string>} subjects - Native advisory subjects of the configured durables.
 * @param {string} eventStream - The stream of the monitored consumers.
 * @param {ConsumerAdvisorySubjectMatch} match - The required relation between both sets.
 * @returns {boolean} Whether the captured subjects satisfy the match.
 */
function hasLatchSubjects(
  captured: readonly string[],
  subjects: ReadonlySet<string>,
  eventStream: string,
  match: ConsumerAdvisorySubjectMatch,
): boolean {
  const distinct: ReadonlySet<string> = new Set(captured);
  const coversExpected: boolean = [...subjects].every((subject: string): boolean =>
    distinct.has(subject),
  );
  if (distinct.size !== captured.length || !coversExpected) return false;
  if (match !== 'covers') return captured.length === subjects.size;
  return (
    captured.length <= TERMINAL_ADVISORY_KINDS.length * MAX_DURABLES_IN_ADVISORY_STREAM &&
    captured.every((subject: string): boolean => isTerminalAdvisorySubject(subject, eventStream))
  );
}

/**
 * Function isConsumerAdvisoryStream
 *
 * @description
 * Requires the exact persistent latch configuration. A retained advisory can be replaced by
 * another advisory or cleared by an operator. Normal retention cannot clear the latch. The match
 * relaxes only the subject comparison; every other latch setting stays required.
 *
 * @param {StreamInfo} info - Current stream metadata from JetStream.
 * @param {string} name - Configured stream name.
 * @param {ReadonlySet<string>} subjects - Native advisory subjects of the configured durables.
 * @param {string} eventStream - The stream of the monitored consumers.
 * @param {ConsumerAdvisorySubjectMatch} match - The required subject relation, `exact` by default.
 * @returns {boolean} Whether the stream has the latch configuration and matching subjects.
 */
export function isConsumerAdvisoryStream(
  { config }: StreamInfo,
  name: string,
  subjects: ReadonlySet<string>,
  eventStream: string,
  match: ConsumerAdvisorySubjectMatch = 'exact',
): boolean {
  return (
    config.name === name &&
    config.storage === StorageType.File &&
    config.retention === RetentionPolicy.Limits &&
    config.discard === DiscardPolicy.Old &&
    config.max_msgs === 1 &&
    config.max_age === 0 &&
    config.max_bytes === -1 &&
    config.max_msg_size === -1 &&
    config.max_msgs_per_subject === -1 &&
    !config.sealed &&
    !config.deny_delete &&
    !config.discard_new_per_subject &&
    config.allow_msg_ttl !== true &&
    config.allow_msg_schedules !== true &&
    !config.allow_rollup_hdrs &&
    config.mirror === undefined &&
    (config.sources?.length ?? 0) === 0 &&
    config.subject_transform === undefined &&
    config.republish === undefined &&
    Array.isArray(config.subjects) &&
    hasLatchSubjects(config.subjects, subjects, eventStream, match)
  );
}
