-- How many periods a credit balance has started. A hold records the number it
-- was taken in and, when it ends, reads a higher one as "my period has ended",
-- in place of comparing two rows' created_at, which can be the same
-- millisecond.
--
-- Additive. A constant default is a catalogue change in Postgres 11 and later:
-- the table is not rewritten, and the ACCESS EXCLUSIVE lock on
-- billing.credit_balances is held only for that change. With lock_timeout the
-- migration gives up after 5 seconds behind a long transaction instead of
-- queueing every credit operation behind itself; it can then be run again.
--
-- Existing balances start at 0. Holds that are open now recorded no number
-- and are still told by time, exactly as before this migration.
SET lock_timeout = '5s';
ALTER TABLE "billing"."credit_balances" ADD COLUMN "period_seq" INTEGER NOT NULL DEFAULT 0;
RESET lock_timeout;
