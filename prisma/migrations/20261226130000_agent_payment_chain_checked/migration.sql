-- When the scheduled check compared a payment that has an end (paid, expired)
-- with the chain. Null: not compared yet. One look is enough: after the end
-- of its window an authorization's nonce no longer changes on chain.
--
-- Additive and nullable; the release running during the deploy neither reads
-- nor writes the columns.
SET lock_timeout = '5s';

ALTER TABLE billing.wallet_agent_payments ADD COLUMN chain_checked_at TIMESTAMPTZ(6);
ALTER TABLE billing.wallet_payments ADD COLUMN chain_checked_at TIMESTAMPTZ(6);
