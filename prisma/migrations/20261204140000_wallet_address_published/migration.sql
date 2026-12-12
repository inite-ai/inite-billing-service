-- An agent may publish its wallet's address under its DID, so that a payer can
-- check that an address it is asked to pay is that agent's. False on every
-- existing wallet: nothing is published until its owner says so.
ALTER TABLE "billing"."wallets" ADD COLUMN "address_published" BOOLEAN NOT NULL DEFAULT false;
