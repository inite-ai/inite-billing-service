ALTER TABLE billing.wallets
  ADD COLUMN agent_daily_raw VARCHAR(20),
  ADD COLUMN agent_monthly_raw VARCHAR(20);

ALTER TABLE billing.wallet_agent_payments ADD COLUMN operation_hash VARCHAR(64);
CREATE UNIQUE INDEX wallet_agent_payments_operation_hash_key
  ON billing.wallet_agent_payments(operation_hash);
