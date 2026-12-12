-- A proxied MCP server can be paid for one tool call directly by x402. Null on
-- existing rows: they are paid from the credit balance only, as before.
ALTER TABLE "billing"."mcp_servers" ADD COLUMN "x402_credit_price" VARCHAR(20);

-- An authorization that pays a tool call: which server, which call. Null on
-- every existing row (orders and withdrawals), which a unique index ignores.
ALTER TABLE "billing"."x402_payments" ADD COLUMN "mcp_server_id" UUID;
ALTER TABLE "billing"."x402_payments" ADD COLUMN "call_key" VARCHAR(400);
ALTER TABLE "billing"."x402_payments" ADD COLUMN "fingerprint" VARCHAR(64);
CREATE UNIQUE INDEX "x402_payments_mcp_server_id_call_key_key" ON "billing"."x402_payments"("mcp_server_id", "call_key");
