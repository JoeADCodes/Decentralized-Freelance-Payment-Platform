-- AlterTable
ALTER TABLE "Dispute" ADD COLUMN "legalHold" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "DisputeEvidence" ADD COLUMN "contentHash" TEXT,
ADD COLUMN "contentBytes" INTEGER,
ADD COLUMN "purgedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "DisputeEvidenceAccessLog" (
    "id" TEXT NOT NULL,
    "disputeId" TEXT NOT NULL,
    "evidenceId" TEXT,
    "actorAddress" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DisputeEvidenceAccessLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DisputeEvidence_purgedAt_idx" ON "DisputeEvidence"("purgedAt");

-- CreateIndex
CREATE INDEX "DisputeEvidenceAccessLog_disputeId_createdAt_idx" ON "DisputeEvidenceAccessLog"("disputeId", "createdAt");

-- CreateIndex
CREATE INDEX "DisputeEvidenceAccessLog_evidenceId_createdAt_idx" ON "DisputeEvidenceAccessLog"("evidenceId", "createdAt");

-- CreateIndex
CREATE INDEX "DisputeEvidenceAccessLog_actorAddress_createdAt_idx" ON "DisputeEvidenceAccessLog"("actorAddress", "createdAt");
