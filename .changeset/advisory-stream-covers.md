---
'@cadenway/nest-messaging': minor
---

Add an opt-in `covers` subject match to the terminal consumer advisory stream checks. Pass
`{ subjectMatch: 'covers' }` as the last argument of `isConsumerAdvisoryStreamClear` or
`consumerAdvisoryStreamState` to accept a latch that also captures the terminal advisories of other
durables of the same event stream, so replicas with different gating durables can share one latch
during a rolling deploy: add the new durable's subjects to the latch first, then enable the durable.
Any retained advisory still holds the latch. The default `exact` match is unchanged.
