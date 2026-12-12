-- A price per tool on a proxied MCP server. Null on existing rows: every tool
-- still costs the server's credits_per_call.
ALTER TABLE "billing"."mcp_servers" ADD COLUMN "tool_prices" JSONB;

-- credit_usages gains the type 'hold': credits taken before the gateway calls
-- an operator's server, settled into 'consume' or given back after. The sweep
-- that releases holds nobody settled finds them by type and age.
CREATE INDEX "credit_usages_type_created_at_idx" ON "billing"."credit_usages"("type", "created_at");
