# Wallet-owned timeout recovery

A deadline means the transaction service has not received a result. It does not
prove that the debit or credit failed. The timeout job therefore requests a wallet
decision instead of failing a transfer or publishing a synthetic credit failure.

## Decisions and money

The wallet service stores one `wallet_transfers` row per transfer. Every monetary
handler and refund replay locks that row before updating a wallet. The balance,
ledger, decision and resulting outbox records commit together.

- `PENDING`: no debit; initiation may debit.
- `DEBITED`: sender debited; credit or cancellation may win.
- `COMPLETED`: receiver credited; refunds are refused.
- `REFUND_PENDING`: credit is closed; refund remains outstanding.
- `FAILED`: cancelled before debit, business rejection, or completed refund.

Recovery cancels `PENDING` without moving money, closes credit on `DEBITED`, and
refunds only a recorded debit. Closing credit commits before the refund attempt,
so a failed refund cannot reopen credit. A later recovery resumes the refund.
Cancellation leaves a durable row: delayed initiation and debit notifications
cannot restart the transfer.

`transfer.recovery-requested` carries the stored transfer context.
`wallet.transfer-recovered` confirms `COMPLETED` or `FAILED`; recovery reports
failure after any required refund commits. Repeated requests can repeat outcomes,
but cannot repeat balance changes or terminal transaction outbox events.

The transaction scheduler claims up to 100 due nonterminal rows with `FOR UPDATE
SKIP LOCKED`. It orders by `COALESCE(next_recovery_at, timeout_at)` and transfer ID,
then increments `recovery_attempts` and schedules the next request from the
database claim time. The first request is due at the original timeout. Delays
after successive requests are 10, 20, 40, 80, 160 and then 300 seconds until
settlement. A claim counts when the request is durably queued, even if Kafka
is offline. The counter and deadline survive restarts. A corrected transfer
can wait five minutes plus scheduler and queue delay for another request.
The scheduler still checks every ten seconds.

The counter, deadline and request outbox insert share a transaction. Concurrent schedulers
cannot claim the same row within the interval, and unresolved rows move behind
other due work.

Both outbox publishers await broker acknowledgement before marking publication.
Each service instance runs at most one publication batch at a time; slow Kafka
does not let interval invocations occupy the entire database pool.
Crash after broker acceptance but before database commit can duplicate delivery;
transfer decisions and deterministic refund ledger IDs make that safe. Publishers
can reorder events across batches; the protocol does not require global ordering.

## Published outbox retention

Cleanup is disabled unless `OUTBOX_RETENTION_DAYS` is set for that service.
Use a whole number from 1 to 36500 (for example, `7`). Empty or invalid values
prevent startup. Each day is 24 hours. Remove the setting and restart to disable
future deletion. Archive any required history before enabling cleanup: the first
run can delete existing rows and deletion is permanent.

Each instance runs one batch per minute, skipping overlapping runs. It deletes
up to 1,000 unlocked rows strictly older than the configured age measured from
`published_at` using the database clock, oldest first. Unpublished rows stay
indefinitely. Publication means the broker acknowledged the message; it does
not confirm downstream processing. Cleanup leaves ledgers, decisions and
dead letters untouched.

The interval sets a minimum age. Sustained traffic above about 16.7 published
rows per second per instance can outpace deletion. Locked rows and failed jobs
also delay cleanup. Monitor the age and count of expired rows in each database.

## Failures and replay

Missing wallets and insufficient balance are business rejections. Database and
broker faults are not: handlers throw for redelivery instead of publishing a
business failure. Conflicting decisions, malformed IDs and unsafe amounts are
saved to the existing DLQ without moving money.

A recovery that keeps failing in the same way updates one DLQ entry instead of
adding one per retry. `attempt_count` is the number of failed recoveries,
`created_at` is the first, and the payload timestamp is from the last one
recorded. Each failure sets the entry back to `PENDING`. Replay updates status
only if the attempt count still matches the entry it read. This keeps a newer
failure visible even if requests arrive out of timestamp order.

For a valid transfer ID, recovery groups failures by reason, transfer ID, both
wallet IDs, amount and protocol version. For a missing or invalid transfer ID,
it uses the reason and the full payload except the top-level `timestamp`.
Object key order is ignored; array order matters. Other topics always add a new entry.

The transaction service settles a recovered transfer only on `COMPLETED` or
`FAILED`. It logs and skips results with any other status, a malformed transfer ID
or an empty payload; the transfer stays unresolved, so scheduled recovery asks
again.

Normal credit rejection preserves the existing API meaning: transaction `FAILED`
does **not** prove the sender refund has completed. Refund failures use three
attempts and then the DLQ. Since terminal transactions are not scheduler
candidates, these failures can require manual DLQ replay. Replay consults the
same wallet decision and debit evidence; a credited receiver or contradictory
history causes a failed replay, not `PROCESSED`.

## Upgrade boundary

This is a coordinated protocol upgrade, **not a rolling mixed-version upgrade**.
New monetary messages carry `protocolVersion: 2`. The marker distinguishes
versions inside the trusted system; it is not authentication.

Before enabling the new writers:

1. Pause transfer creation and stop/drain all old consumers, outbox publishers
   and HTTP DLQ replay writers.
2. Back up both databases and inventory terminal transactions, queued Kafka
   messages, unpublished outboxes and outstanding DLQ entries. List nonterminal
   transfers with `amount > 9007199254740991` directly in PostgreSQL. They are
   outside the supported safe-integer range, conversion may lose precision, and
   the wallet refuses them. Resolve them manually; they stay unresolved otherwise.
3. Review and apply the additive schema in
   `docker/timeout-recovery-schema.sql` through the approved maintenance process.
   The psql script defaults to `transaction_db`, `wallet_db` and `wallet_user`;
   override its `transaction_database`, `wallet_database` and `wallet_role`
   variables for configured names. It assigns the new table to the wallet
   application role, adds `transfers.recovery_attempts` with default zero, and
   indexes the ledger by `transaction_id` and both outboxes by `(published_at, id)`.
   Reapply the script before upgrading from an earlier recovery release, even
   with cleanup disabled. Existing deadlines stay in place; the next claim
   starts the backoff sequence. Index builds block writes to their tables.
   Use a maintenance administrator able to alter
   both databases and assign that owner, then verify table access using the actual service role.
   This repository does not apply it automatically. Local schema sync and the
   destructive e2e setup use the registered entities instead.
4. Start only new-version services. Do not re-enable old writers.

New wallet handlers quarantine unversioned initiation, debit and credit-failure
commands, including old unpublished outbox records when delivered. They never
execute or retag those commands automatically. Normal HTTP replay refuses their
payloads. Transaction handlers ignore old result notifications as settlement
authority and leave overdue nonterminal transfers for recovery.

A recovery request supplies trusted sender, receiver and amount from the stored
transaction. Under the decision lock, a missing wallet decision is initialized
from ledger evidence:

| Debit | Credit | Refund | Decision |
| --- | --- | --- | --- |
| absent | absent | absent | Cancel without debit |
| present | absent | absent | Close credit and refund debit |
| present | present | absent | Complete, no refund |
| present | absent | present | Already refunded |
| any inconsistent combination | | | Quarantine; no terminal outcome |

All entries must match wallet identity, ledger type and amount. The debit ledger
does not record the receiver; that context comes from the transaction, not a
legacy debit message. Failed validation rolls back the newly inserted decision
placeholder. A separate DLQ transaction records the conflict, so retry cannot
mistake an unvalidated placeholder for a cancellation.

Unversioned delayed initiation for an old terminal transaction cannot move money.
Already incorrect historical transaction statuses or balances still need manual
audit. This code does not repair them or provide an automatic legacy-command
replay/import tool. Keep quarantined messages for that audit; do not add a version
marker merely to bypass the fence.

No deployment or production data changes are implied by the presence of the SQL.
