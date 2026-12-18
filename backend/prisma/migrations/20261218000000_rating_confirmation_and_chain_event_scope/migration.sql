-- CreateEnum
CREATE TYPE "RatingStatus" AS ENUM ('PENDING', 'CONFIRMED', 'FAILED', 'REJECTED');

-- AlterTable: Rating confirmation tracking (#524)
ALTER TABLE "Rating"
  ADD COLUMN "status" "RatingStatus" NOT NULL DEFAULT 'PENDING',
  ADD COLUMN "txHash" TEXT,
  ADD COLUMN "confirmedLedger" INTEGER,
  ADD COLUMN "confirmedEventId" TEXT,
  ADD COLUMN "confirmedAt" TIMESTAMP(3),
  ADD COLUMN "failureReason" TEXT,
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE "Rating" ALTER COLUMN "updatedAt" DROP DEFAULT;

UPDATE "Rating" SET "status" = 'CONFIRMED' WHERE "status" = 'PENDING';

CREATE UNIQUE INDEX "Rating_txHash_key" ON "Rating"("txHash");
CREATE INDEX "Rating_rateeId_status_idx" ON "Rating"("rateeId", "status");
CREATE INDEX "Rating_status_idx" ON "Rating"("status");

-- AlterTable: ChainEvent scope and payload for dispute/config events (#530)
ALTER TABLE "ChainEvent"
  ALTER COLUMN "escrowId" DROP NOT NULL,
  ADD COLUMN "disputeId" BIGINT,
  ADD COLUMN "contractId" TEXT,
  ADD COLUMN "eventIndex" INTEGER,
  ADD COLUMN "payload" JSONB;

CREATE INDEX "ChainEvent_disputeId_ledger_idx" ON "ChainEvent"("disputeId", "ledger");
CREATE INDEX "ChainEvent_contractId_ledger_idx" ON "ChainEvent"("contractId", "ledger");
