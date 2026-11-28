---
'@cadenway/nest-common': minor
---

Keep the backend error that ends a session in the middle of a transaction. When PostgreSQL ends
the session between two statements (for example SQLSTATE `25P03` after
`idle_in_transaction_session_timeout`) or the socket fails, the tenant and system runners append a
new exported `TransactionConnectionLostError` to the end of the cause chain of the rejection. It
holds the first error the client emitted, with its SQLSTATE `code`, and a `phase` of
`before-commit` (not committed) or `commit-sent` (outcome unknown). The rejected error keeps its
class and message, and retries are unchanged.
