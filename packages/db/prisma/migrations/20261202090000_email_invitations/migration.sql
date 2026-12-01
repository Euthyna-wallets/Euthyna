-- Invitations by email (Members): the name the inviter gave and the hash of the link's secret.
ALTER TABLE "invitation" ADD COLUMN "name" TEXT;
ALTER TABLE "invitation" ADD COLUMN "tokenHash" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "invitation_tokenHash_key" ON "invitation"("tokenHash");
