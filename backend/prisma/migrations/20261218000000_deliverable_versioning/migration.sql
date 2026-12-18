-- CreateEnum
CREATE TYPE "DeliverableStatus" AS ENUM ('CURRENT', 'SUPERSEDED');

-- DropIndex
DROP INDEX IF EXISTS "Deliverable_milestoneId_idx";

-- AlterTable
ALTER TABLE "Deliverable"
ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN "status" "DeliverableStatus" NOT NULL DEFAULT 'CURRENT',
ADD COLUMN "replacesId" TEXT,
ADD COLUMN "replacedAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "Deliverable_replacesId_key" ON "Deliverable"("replacesId");

-- CreateIndex
CREATE UNIQUE INDEX "Deliverable_milestoneId_version_key" ON "Deliverable"("milestoneId", "version");

-- CreateIndex
CREATE INDEX "Deliverable_milestoneId_status_idx" ON "Deliverable"("milestoneId", "status");

-- AddForeignKey
ALTER TABLE "Deliverable"
ADD CONSTRAINT "Deliverable_replacesId_fkey"
FOREIGN KEY ("replacesId") REFERENCES "Deliverable"("id")
ON DELETE SET NULL ON UPDATE CASCADE;
