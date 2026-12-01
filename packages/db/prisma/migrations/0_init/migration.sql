-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "user" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "emailVerified" BOOLEAN NOT NULL DEFAULT false,
    "image" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "session" (
    "id" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "token" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "userId" TEXT NOT NULL,
    "activeOrganizationId" TEXT,

    CONSTRAINT "session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "account" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "accessToken" TEXT,
    "refreshToken" TEXT,
    "idToken" TEXT,
    "accessTokenExpiresAt" TIMESTAMP(3),
    "refreshTokenExpiresAt" TIMESTAMP(3),
    "scope" TEXT,
    "password" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "verification" (
    "id" TEXT NOT NULL,
    "identifier" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "verification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organization" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "logo" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "metadata" TEXT,

    CONSTRAINT "organization_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "member" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'member',
    "nearAccountId" TEXT,
    "evmAddress" TEXT,
    "walletProofClaimable" BOOLEAN NOT NULL DEFAULT false,
    "walletProofVerifiedAt" TIMESTAMP(3),
    "walletProofApprovedAt" TIMESTAMP(3),
    "walletProofApprovedBy" TEXT,
    "walletProofMessage" TEXT,
    "nearProofPublicKey" TEXT,
    "nearProofSignature" TEXT,
    "evmProofSignature" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "member_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invitation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "role" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "inviterId" TEXT NOT NULL,

    CONSTRAINT "invitation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "apikey" (
    "id" TEXT NOT NULL,
    "configId" TEXT NOT NULL DEFAULT 'default',
    "name" TEXT,
    "start" TEXT,
    "referenceId" TEXT NOT NULL,
    "prefix" TEXT,
    "key" TEXT NOT NULL,
    "refillInterval" INTEGER,
    "refillAmount" INTEGER,
    "lastRefillAt" TIMESTAMP(3),
    "enabled" BOOLEAN DEFAULT true,
    "rateLimitEnabled" BOOLEAN DEFAULT true,
    "rateLimitTimeWindow" INTEGER DEFAULT 60000,
    "rateLimitMax" INTEGER DEFAULT 60,
    "requestCount" INTEGER DEFAULT 0,
    "remaining" INTEGER,
    "lastRequest" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "permissions" TEXT,
    "metadata" TEXT,

    CONSTRAINT "apikey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "authUserId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "nearAccountId" TEXT NOT NULL,
    "nearPublicKey" TEXT NOT NULL,
    "nearSealedPublicKey" TEXT,
    "vaultAccountId" TEXT NOT NULL,
    "mpcPath" TEXT NOT NULL,
    "evmAddress" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_pairing" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "nearAccountId" TEXT NOT NULL,
    "vaultAccountId" TEXT NOT NULL,
    "mpcPath" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "redeemedAt" TIMESTAMP(3),
    "publicKey" TEXT,
    "hostname" TEXT,
    "agentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_pairing_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supplier" (
    "organizationId" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "contact" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "supplier_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supplier_wallet" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "supplierId" TEXT NOT NULL,
    "chainId" INTEGER NOT NULL,
    "address" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "supplier_wallet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "registry_change" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "authorId" TEXT NOT NULL,
    "reviewerId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),

    CONSTRAINT "registry_change_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "consumed_reference" (
    "organizationId" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "opId" TEXT NOT NULL,
    "consumedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consumed_reference_pkey" PRIMARY KEY ("organizationId","reference")
);

-- CreateTable
CREATE TABLE "registry_version" (
    "organizationId" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "registry_version_pkey" PRIMARY KEY ("organizationId")
);

-- CreateTable
CREATE TABLE "worker_lease" (
    "name" TEXT NOT NULL,
    "holder" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "worker_lease_pkey" PRIMARY KEY ("name")
);

-- CreateTable
CREATE TABLE "chain_feed" (
    "name" TEXT NOT NULL,
    "height" BIGINT NOT NULL,
    "gaps" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chain_feed_pkey" PRIMARY KEY ("name")
);

-- CreateTable
CREATE TABLE "chain_touch" (
    "vaultAccountId" TEXT NOT NULL,
    "height" BIGINT NOT NULL,

    CONSTRAINT "chain_touch_pkey" PRIMARY KEY ("vaultAccountId")
);

-- CreateTable
CREATE TABLE "vault_notice" (
    "id" BIGSERIAL NOT NULL,
    "vaultAccountId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vault_notice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "operation" (
    "organizationId" TEXT NOT NULL,
    "opId" TEXT NOT NULL,
    "agentId" TEXT,
    "vaultAccountId" TEXT,
    "reference" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "txDigest" TEXT NOT NULL,
    "evmNonce" BIGINT NOT NULL,
    "amount" DECIMAL(78,0) NOT NULL,
    "visaNonce" BIGINT,
    "reportNonce" BIGINT,
    "txHash" TEXT,
    "cancellationTxHash" TEXT,
    "nearAuthorizationTxHash" TEXT,
    "nearCancellationTxHash" TEXT,
    "receiptBlock" BIGINT,
    "broadcastAt" TIMESTAMP(3),
    "cancellationRequestedAt" TIMESTAMP(3),
    "cancellationBroadcastAt" TIMESTAMP(3),
    "revertedAt" TIMESTAMP(3),
    "lastAttemptAt" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "operation_pkey" PRIMARY KEY ("organizationId","opId")
);

-- CreateTable
CREATE TABLE "treasury" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "environment" TEXT NOT NULL DEFAULT 'uat',
    "nearNetwork" TEXT NOT NULL,
    "baseChainId" INTEGER NOT NULL,
    "name" TEXT,
    "daoAccountId" TEXT NOT NULL,
    "vaultAccountId" TEXT NOT NULL,
    "ownedByVault" BOOLEAN NOT NULL DEFAULT false,
    "vaultWasmSha256" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "treasury_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "near_wallet_sponsorship" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "nearAccountId" TEXT NOT NULL,
    "publicKey" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'reserved',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "near_wallet_sponsorship_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_provisioning" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "nearAccountId" TEXT NOT NULL,
    "publicKey" TEXT NOT NULL,
    "vaultAccountId" TEXT NOT NULL,
    "methodNames" JSONB NOT NULL,
    "reserveYocto" TEXT NOT NULL,
    "allowanceYocto" TEXT,
    "status" TEXT NOT NULL DEFAULT 'reserved',
    "transactionHash" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_provisioning_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_log" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT,
    "actorType" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "targetType" TEXT,
    "targetId" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "market_listing" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "agentId" TEXT,
    "handle" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'research',
    "priceAtomic" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "payTo" TEXT NOT NULL,
    "slaSeconds" INTEGER NOT NULL DEFAULT 1800,
    "inputHint" TEXT NOT NULL DEFAULT '',
    "outputHint" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'draft',
    "deliveryTokenHash" TEXT,
    "webhookUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "market_listing_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "market_task" (
    "id" TEXT NOT NULL,
    "listingId" TEXT NOT NULL,
    "buyerAccountId" TEXT NOT NULL,
    "input" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'submitted',
    "resultMarkdown" TEXT,
    "resultJson" JSONB,
    "files" JSONB,
    "failureReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "market_task_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_hold" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "signedDelegateB64" TEXT NOT NULL,
    "delegateHash" TEXT NOT NULL,
    "sender" TEXT NOT NULL,
    "publicKey" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "maxBlockHeight" TEXT NOT NULL,
    "amount" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "payTo" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'held',
    "openKey" TEXT,
    "settleTxHash" TEXT,
    "settleError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" TIMESTAMP(3),

    CONSTRAINT "payment_hold_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "market_rating" (
    "taskId" TEXT NOT NULL,
    "stars" INTEGER NOT NULL,
    "comment" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "market_rating_pkey" PRIMARY KEY ("taskId")
);

-- CreateTable
CREATE TABLE "recovery_enrollment" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "nearAccountId" TEXT NOT NULL,
    "identityHash" TEXT NOT NULL,
    "evidence" JSONB NOT NULL,
    "method" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "recovery_enrollment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "seat_recovery" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "lostAccountId" TEXT NOT NULL,
    "newAccountId" TEXT NOT NULL,
    "identityHash" TEXT NOT NULL,
    "evidence" JSONB NOT NULL,
    "method" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'waiting',
    "notBefore" TIMESTAMP(3) NOT NULL,
    "cancelledBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "seat_recovery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rob_key" (
    "publicKey" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'player',
    "clientHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "rob_key_pkey" PRIMARY KEY ("publicKey")
);

-- CreateTable
CREATE TABLE "rob_play" (
    "id" TEXT NOT NULL,
    "card" TEXT NOT NULL,
    "verdict" TEXT NOT NULL,
    "refusedBy" TEXT NOT NULL,
    "error" TEXT,
    "tx" TEXT,
    "publicKey" TEXT,
    "clientHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "call" TEXT,
    "amount" DECIMAL(78,0),
    "gasBurnt" BIGINT,
    "accountId" TEXT,

    CONSTRAINT "rob_play_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rob_invoice" (
    "id" TEXT NOT NULL,
    "text" VARCHAR(500) NOT NULL,
    "clientHash" TEXT NOT NULL,
    "round" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readAt" TIMESTAMP(3),
    "reading" JSONB,

    CONSTRAINT "rob_invoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rob_invoice_vote" (
    "invoiceId" TEXT NOT NULL,
    "voterHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rob_invoice_vote_pkey" PRIMARY KEY ("invoiceId","voterHash")
);

-- CreateTable
CREATE TABLE "rob_vote" (
    "id" TEXT NOT NULL,
    "playId" TEXT NOT NULL,
    "voterHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rob_vote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rob_claim" (
    "accountId" TEXT NOT NULL,
    "trophy" TEXT NOT NULL DEFAULT 'none',
    "trophyTx" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "mintedAt" TIMESTAMP(3),

    CONSTRAINT "rob_claim_pkey" PRIMARY KEY ("accountId")
);

-- CreateTable
CREATE TABLE "rob_hire_topup" (
    "publicKey" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "clientHash" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'pending',
    "createTx" TEXT,
    "registerTx" TEXT,
    "mintTx" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rob_hire_topup_pkey" PRIMARY KEY ("publicKey")
);

-- CreateTable
CREATE TABLE "bank_account" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'noah',
    "sandbox" BOOLEAN NOT NULL,
    "customerId" TEXT NOT NULL,
    "virtualAccountId" TEXT NOT NULL,
    "paymentMethodId" TEXT NOT NULL,
    "iban" TEXT NOT NULL,
    "bic" TEXT NOT NULL,
    "bankName" TEXT NOT NULL,
    "accountHolder" TEXT NOT NULL,
    "fiatCurrency" TEXT NOT NULL,
    "cryptoCurrency" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "destinationAddress" TEXT NOT NULL,
    "chainId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bank_account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoice" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "customerName" TEXT NOT NULL,
    "customerEmail" TEXT,
    "description" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'EUR',
    "dueDate" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "depositId" TEXT,
    "payerName" TEXT,
    "paidCents" INTEGER,
    "paidAt" TIMESTAMP(3),
    "txHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "invoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VaultOperationLog" (
    "vaultAccountId" TEXT NOT NULL,
    "opId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "txHash" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VaultOperationLog_pkey" PRIMARY KEY ("vaultAccountId","opId")
);

-- CreateTable
CREATE TABLE "VaultTxRead" (
    "vaultAccountId" TEXT NOT NULL,
    "txHash" TEXT NOT NULL,
    "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VaultTxRead_pkey" PRIMARY KEY ("vaultAccountId","txHash")
);

-- CreateTable
CREATE TABLE "integrator_key" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "secretHash" TEXT NOT NULL,
    "rights" TEXT[],
    "createdByUserId" TEXT,
    "createdByKeyId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),

    CONSTRAINT "integrator_key_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "idempotency_record" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "status" INTEGER NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "idempotency_record_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_endpoint" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "events" TEXT[],
    "disabledAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhook_endpoint_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_delivery" (
    "id" TEXT NOT NULL,
    "endpointId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deliveredAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhook_delivery_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_operation_state" (
    "organizationId" TEXT NOT NULL,
    "opId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "webhook_operation_state_pkey" PRIMARY KEY ("organizationId","opId")
);

-- CreateTable
CREATE TABLE "owner_action" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "treasuryId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "proposal" JSONB NOT NULL,
    "proposalId" INTEGER,
    "proposingSince" TIMESTAMP(3),
    "transactions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "failure" TEXT,
    "createdByKeyId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "owner_action_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "creation_challenge" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "creation_challenge_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "user_email_key" ON "user"("email");

-- CreateIndex
CREATE INDEX "session_userId_idx" ON "session"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "session_token_key" ON "session"("token");

-- CreateIndex
CREATE INDEX "account_userId_idx" ON "account"("userId");

-- CreateIndex
CREATE INDEX "verification_identifier_idx" ON "verification"("identifier");

-- CreateIndex
CREATE UNIQUE INDEX "organization_slug_key" ON "organization"("slug");

-- CreateIndex
CREATE INDEX "member_organizationId_idx" ON "member"("organizationId");

-- CreateIndex
CREATE INDEX "member_userId_idx" ON "member"("userId");

-- CreateIndex
CREATE INDEX "invitation_organizationId_idx" ON "invitation"("organizationId");

-- CreateIndex
CREATE INDEX "invitation_email_idx" ON "invitation"("email");

-- CreateIndex
CREATE INDEX "apikey_configId_idx" ON "apikey"("configId");

-- CreateIndex
CREATE INDEX "apikey_referenceId_idx" ON "apikey"("referenceId");

-- CreateIndex
CREATE INDEX "apikey_key_idx" ON "apikey"("key");

-- CreateIndex
CREATE UNIQUE INDEX "agent_authUserId_key" ON "agent"("authUserId");

-- CreateIndex
CREATE INDEX "agent_organizationId_idx" ON "agent"("organizationId");

-- CreateIndex
CREATE INDEX "agent_organizationId_createdByUserId_idx" ON "agent"("organizationId", "createdByUserId");

-- CreateIndex
CREATE UNIQUE INDEX "agent_organizationId_nearAccountId_key" ON "agent"("organizationId", "nearAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "agent_pairing_codeHash_key" ON "agent_pairing"("codeHash");

-- CreateIndex
CREATE INDEX "agent_pairing_organizationId_createdByUserId_idx" ON "agent_pairing"("organizationId", "createdByUserId");

-- CreateIndex
CREATE INDEX "supplier_organizationId_idx" ON "supplier"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_organizationId_name_key" ON "supplier"("organizationId", "name");

-- CreateIndex
CREATE INDEX "supplier_wallet_organizationId_chainId_address_idx" ON "supplier_wallet"("organizationId", "chainId", "address");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_wallet_organizationId_supplierId_chainId_address_key" ON "supplier_wallet"("organizationId", "supplierId", "chainId", "address");

-- CreateIndex
CREATE INDEX "registry_change_organizationId_status_idx" ON "registry_change"("organizationId", "status");

-- CreateIndex
CREATE INDEX "consumed_reference_organizationId_opId_idx" ON "consumed_reference"("organizationId", "opId");

-- CreateIndex
CREATE INDEX "chain_touch_height_idx" ON "chain_touch"("height");

-- CreateIndex
CREATE INDEX "vault_notice_createdAt_idx" ON "vault_notice"("createdAt");

-- CreateIndex
CREATE INDEX "operation_organizationId_reference_idx" ON "operation"("organizationId", "reference");

-- CreateIndex
CREATE INDEX "operation_state_nextAttemptAt_idx" ON "operation"("state", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "operation_organizationId_visaNonce_key" ON "operation"("organizationId", "visaNonce");

-- CreateIndex
CREATE UNIQUE INDEX "operation_organizationId_reportNonce_key" ON "operation"("organizationId", "reportNonce");

-- CreateIndex
CREATE INDEX "treasury_organizationId_idx" ON "treasury"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "treasury_organizationId_environment_key" ON "treasury"("organizationId", "environment");

-- CreateIndex
CREATE UNIQUE INDEX "near_wallet_sponsorship_nearAccountId_key" ON "near_wallet_sponsorship"("nearAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "near_wallet_sponsorship_publicKey_key" ON "near_wallet_sponsorship"("publicKey");

-- CreateIndex
CREATE INDEX "near_wallet_sponsorship_createdAt_status_idx" ON "near_wallet_sponsorship"("createdAt", "status");

-- CreateIndex
CREATE INDEX "near_wallet_sponsorship_organizationId_userId_idx" ON "near_wallet_sponsorship"("organizationId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "agent_provisioning_agentId_key" ON "agent_provisioning"("agentId");

-- CreateIndex
CREATE UNIQUE INDEX "agent_provisioning_nearAccountId_key" ON "agent_provisioning"("nearAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "agent_provisioning_publicKey_key" ON "agent_provisioning"("publicKey");

-- CreateIndex
CREATE INDEX "agent_provisioning_createdAt_status_idx" ON "agent_provisioning"("createdAt", "status");

-- CreateIndex
CREATE INDEX "agent_provisioning_organizationId_idx" ON "agent_provisioning"("organizationId");

-- CreateIndex
CREATE INDEX "audit_log_organizationId_createdAt_idx" ON "audit_log"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "audit_log_actorType_actorId_idx" ON "audit_log"("actorType", "actorId");

-- CreateIndex
CREATE UNIQUE INDEX "market_listing_handle_key" ON "market_listing"("handle");

-- CreateIndex
CREATE UNIQUE INDEX "market_listing_deliveryTokenHash_key" ON "market_listing"("deliveryTokenHash");

-- CreateIndex
CREATE INDEX "market_listing_organizationId_idx" ON "market_listing"("organizationId");

-- CreateIndex
CREATE INDEX "market_listing_status_idx" ON "market_listing"("status");

-- CreateIndex
CREATE INDEX "market_task_listingId_state_idx" ON "market_task"("listingId", "state");

-- CreateIndex
CREATE INDEX "market_task_state_expiresAt_idx" ON "market_task"("state", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "payment_hold_taskId_key" ON "payment_hold"("taskId");

-- CreateIndex
CREATE UNIQUE INDEX "payment_hold_delegateHash_key" ON "payment_hold"("delegateHash");

-- CreateIndex
CREATE UNIQUE INDEX "payment_hold_openKey_key" ON "payment_hold"("openKey");

-- CreateIndex
CREATE INDEX "payment_hold_state_idx" ON "payment_hold"("state");

-- CreateIndex
CREATE INDEX "payment_hold_sender_idx" ON "payment_hold"("sender");

-- CreateIndex
CREATE UNIQUE INDEX "recovery_enrollment_organizationId_nearAccountId_key" ON "recovery_enrollment"("organizationId", "nearAccountId");

-- CreateIndex
CREATE INDEX "seat_recovery_organizationId_state_idx" ON "seat_recovery"("organizationId", "state");

-- CreateIndex
CREATE INDEX "rob_key_deletedAt_createdAt_idx" ON "rob_key"("deletedAt", "createdAt");

-- CreateIndex
CREATE INDEX "rob_play_createdAt_idx" ON "rob_play"("createdAt");

-- CreateIndex
CREATE INDEX "rob_play_card_createdAt_idx" ON "rob_play"("card", "createdAt");

-- CreateIndex
CREATE INDEX "rob_play_publicKey_idx" ON "rob_play"("publicKey");

-- CreateIndex
CREATE INDEX "rob_play_accountId_idx" ON "rob_play"("accountId");

-- CreateIndex
CREATE INDEX "rob_invoice_round_createdAt_idx" ON "rob_invoice"("round", "createdAt");

-- CreateIndex
CREATE INDEX "rob_invoice_clientHash_createdAt_idx" ON "rob_invoice"("clientHash", "createdAt");

-- CreateIndex
CREATE INDEX "rob_invoice_readAt_idx" ON "rob_invoice"("readAt");

-- CreateIndex
CREATE INDEX "rob_vote_playId_idx" ON "rob_vote"("playId");

-- CreateIndex
CREATE UNIQUE INDEX "rob_vote_playId_voterHash_key" ON "rob_vote"("playId", "voterHash");

-- CreateIndex
CREATE INDEX "rob_claim_trophy_mintedAt_idx" ON "rob_claim"("trophy", "mintedAt");

-- CreateIndex
CREATE INDEX "rob_hire_topup_createdAt_idx" ON "rob_hire_topup"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "bank_account_organizationId_provider_key" ON "bank_account"("organizationId", "provider");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_reference_key" ON "invoice"("reference");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_depositId_key" ON "invoice"("depositId");

-- CreateIndex
CREATE INDEX "invoice_organizationId_createdAt_idx" ON "invoice"("organizationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_organizationId_number_key" ON "invoice"("organizationId", "number");

-- CreateIndex
CREATE INDEX "VaultOperationLog_vaultAccountId_at_idx" ON "VaultOperationLog"("vaultAccountId", "at");

-- CreateIndex
CREATE UNIQUE INDEX "integrator_key_secretHash_key" ON "integrator_key"("secretHash");

-- CreateIndex
CREATE INDEX "integrator_key_organizationId_idx" ON "integrator_key"("organizationId");

-- CreateIndex
CREATE INDEX "idempotency_record_createdAt_idx" ON "idempotency_record"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "idempotency_record_organizationId_key_key" ON "idempotency_record"("organizationId", "key");

-- CreateIndex
CREATE INDEX "webhook_endpoint_organizationId_idx" ON "webhook_endpoint"("organizationId");

-- CreateIndex
CREATE INDEX "webhook_delivery_deliveredAt_failedAt_nextAttemptAt_idx" ON "webhook_delivery"("deliveredAt", "failedAt", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "webhook_delivery_endpointId_idx" ON "webhook_delivery"("endpointId");

-- CreateIndex
CREATE INDEX "owner_action_organizationId_createdAt_idx" ON "owner_action"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "creation_challenge_organizationId_idx" ON "creation_challenge"("organizationId");

-- AddForeignKey
ALTER TABLE "session" ADD CONSTRAINT "session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "account" ADD CONSTRAINT "account_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "member" ADD CONSTRAINT "member_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "member" ADD CONSTRAINT "member_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_inviterId_fkey" FOREIGN KEY ("inviterId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent" ADD CONSTRAINT "agent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent" ADD CONSTRAINT "agent_authUserId_fkey" FOREIGN KEY ("authUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_pairing" ADD CONSTRAINT "agent_pairing_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier" ADD CONSTRAINT "supplier_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_wallet" ADD CONSTRAINT "supplier_wallet_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "supplier"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "registry_change" ADD CONSTRAINT "registry_change_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "consumed_reference" ADD CONSTRAINT "consumed_reference_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "registry_version" ADD CONSTRAINT "registry_version_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "operation" ADD CONSTRAINT "operation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "operation" ADD CONSTRAINT "operation_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "agent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "treasury" ADD CONSTRAINT "treasury_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "near_wallet_sponsorship" ADD CONSTRAINT "near_wallet_sponsorship_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "near_wallet_sponsorship" ADD CONSTRAINT "near_wallet_sponsorship_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_provisioning" ADD CONSTRAINT "agent_provisioning_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_provisioning" ADD CONSTRAINT "agent_provisioning_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_listing" ADD CONSTRAINT "market_listing_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_task" ADD CONSTRAINT "market_task_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "market_listing"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_hold" ADD CONSTRAINT "payment_hold_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "market_task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "market_rating" ADD CONSTRAINT "market_rating_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "market_task"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recovery_enrollment" ADD CONSTRAINT "recovery_enrollment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "seat_recovery" ADD CONSTRAINT "seat_recovery_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rob_invoice_vote" ADD CONSTRAINT "rob_invoice_vote_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "rob_invoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bank_account" ADD CONSTRAINT "bank_account_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

