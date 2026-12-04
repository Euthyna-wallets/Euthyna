-- The EVM chain an operation's transaction is for. Null for operations recorded before it: they
-- are shown on the account's first chain, as all were.
ALTER TABLE "operation" ADD COLUMN "chainId" INTEGER;
