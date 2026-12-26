-- Reviewed maintenance input, NOT an automatic production migration.
-- Stop all old monetary writers first; see docs/TIMEOUT_RECOVERY.md.
\set ON_ERROR_STOP on
\if :{?transaction_database}
\else
  \set transaction_database transaction_db
\endif
\if :{?wallet_database}
\else
  \set wallet_database wallet_db
\endif
\if :{?wallet_role}
\else
  \set wallet_role wallet_user
\endif

\connect :transaction_database
BEGIN;
ALTER TABLE transfers ADD COLUMN IF NOT EXISTS next_recovery_at timestamptz;
ALTER TABLE transfers ADD COLUMN IF NOT EXISTS recovery_attempts integer NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS outbox_published_at_id_idx ON outbox (published_at, id);
CREATE INDEX IF NOT EXISTS transfers_recovery_due_idx
  ON transfers ((COALESCE(next_recovery_at, timeout_at)), transfer_id)
  WHERE status IN ('PENDING', 'DEBITED');
COMMIT;

\connect :wallet_database
BEGIN;
CREATE INDEX IF NOT EXISTS outbox_published_at_id_idx ON outbox (published_at, id);
CREATE TABLE IF NOT EXISTS wallet_transfers (
  transfer_id uuid PRIMARY KEY,
  sender_wallet_id uuid NOT NULL,
  receiver_wallet_id uuid NOT NULL,
  amount bigint NOT NULL,
  status varchar(20) NOT NULL,
  failure_reason text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wallet_ledger_transaction_id_idx
  ON wallet_ledger_entries (transaction_id);
ALTER TABLE wallet_transfers OWNER TO :"wallet_role";
COMMIT;
