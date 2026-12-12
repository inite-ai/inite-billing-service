-- The answer of a paid tool call, kept sealed for as long as its key is
-- remembered: a caller who lost the answer gets it again under the same key
-- instead of paying for the call a second time. Written only with
-- MCP_KEEP_ANSWERS_ENABLED; rows past expires_at are deleted by a sweep.
CREATE TABLE "billing"."mcp_kept_answers" (
    "id" UUID NOT NULL,
    "mcp_server_id" UUID NOT NULL,
    "user_id" VARCHAR(255) NOT NULL,
    "idempotency_key" VARCHAR(255) NOT NULL,
    "call_digest" VARCHAR(64) NOT NULL,
    "content_type" VARCHAR(120) NOT NULL,
    "sealed" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mcp_kept_answers_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "mcp_kept_answers_mcp_server_id_user_id_idempotency_key_key" ON "billing"."mcp_kept_answers"("mcp_server_id", "user_id", "idempotency_key");

CREATE INDEX "mcp_kept_answers_expires_at_idx" ON "billing"."mcp_kept_answers"("expires_at");

ALTER TABLE "billing"."mcp_kept_answers" ADD CONSTRAINT "mcp_kept_answers_mcp_server_id_fkey" FOREIGN KEY ("mcp_server_id") REFERENCES "billing"."mcp_servers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
