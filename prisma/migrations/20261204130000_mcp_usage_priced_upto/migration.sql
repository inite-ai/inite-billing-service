-- A proxied MCP server whose prices are ceilings: its own result says what a
-- call used. False on existing rows: every price stays exact.
ALTER TABLE "billing"."mcp_servers" ADD COLUMN "usage_priced" BOOLEAN NOT NULL DEFAULT false;

-- What an authorization was settled for, which for x402's `upto` scheme can be
-- less than what it allowed. Null on existing rows, where the two are equal.
ALTER TABLE "billing"."x402_payments" ADD COLUMN "settled_raw" VARCHAR(78);
