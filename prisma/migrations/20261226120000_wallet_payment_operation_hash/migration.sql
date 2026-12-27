-- One operation key is one payment for an agent's own wallet too, as it is
-- for an agent in a person's wallet (wallet_agent_payments.operation_hash).
-- The column holds SHA-256 of the wallet id and the key; a repeat under the
-- same key on other terms finds the first payment by it and is refused.
--
-- Additive and nullable: rows written before this have no value, and the
-- release still running during the deploy neither reads nor writes it.
SET lock_timeout = '5s';

ALTER TABLE billing.wallet_payments ADD COLUMN operation_hash VARCHAR(64);
CREATE UNIQUE INDEX wallet_payments_operation_hash_key
  ON billing.wallet_payments(operation_hash);
