---
'@cadenway/nest-common': minor
---

Keep the backend error that ends a session in the middle of a transaction. When PostgreSQL ends
the session between two statements (for example SQLSTATE `25P03` after
`idle_in_transaction_session_timeout`) or the socket fails, the tenant and system runners append a
new exported `TransactionConnectionLostError` as the last link of the cause chain of the
rejection, including when an in-flight query or `COMMIT` rejects with the emitted error itself. It
exposes a `phase` of `before-commit` (not committed) or `commit-sent` (outcome unknown) and the
first error the client emitted as `connectionError`, with its SQLSTATE `code`; that error is also
its `cause` unless it already precedes it in the chain. The rejected error keeps its class and
message, and retries are unchanged.
