-- security_events: one new table and its indexes. Additive: no existing
-- table, column or row is touched, so it is safe on a live database, and a
-- release that does not know the table runs unchanged beside it.
--
-- It holds the typed security events of src/security-events/catalogue.ts:
-- requests refused (401/403), service keys rejected, revealed and replaced,
-- operator actions, settings changed, webhook signatures that failed. The
-- column vocabulary is the one INITE Auth's security_events uses. No column
-- holds a token, an API key, a secret or an e-mail address; `details` carries
-- a scrubbed object. Rows are inserted and read; only the retention job
-- removes them (src/security-events/security-events.retention.ts).

CREATE TABLE "billing"."security_events" (
    "id" BIGSERIAL NOT NULL,
    "ts" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "event" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "reason" TEXT,
    "actor_kind" TEXT NOT NULL,
    "actor_user_id" TEXT,
    "actor_client_id" TEXT,
    "actor_agent_id" TEXT,
    "on_behalf_of_user_id" TEXT,
    "target_type" TEXT,
    "target_id" TEXT,
    "client_id" TEXT,
    "audience" TEXT,
    "route" TEXT,
    "ip" TEXT,
    "ip_net" TEXT,
    "ua_hash" TEXT,
    "request_id" TEXT,
    "details" JSONB,

    CONSTRAINT "security_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "security_events_ts_idx" ON "billing"."security_events"("ts" DESC);
CREATE INDEX "security_events_event_ts_idx" ON "billing"."security_events"("event", "ts" DESC);
CREATE INDEX "security_events_actor_user_id_ts_idx" ON "billing"."security_events"("actor_user_id", "ts" DESC);
CREATE INDEX "security_events_client_id_ts_idx" ON "billing"."security_events"("client_id", "ts" DESC);
CREATE INDEX "security_events_route_ts_idx" ON "billing"."security_events"("route", "ts" DESC);
