#!/usr/bin/env node
/**
 * Bounded migration script to move legacy `data:` base64 payloads out of
 * `DisputeEvidence.fileUrl` and `Deliverable.fileUrl` into configured
 * object storage (`BLOB_LOCAL_DIR` or `BLOB_STORAGE_BACKEND=s3`).
 *
 * Usage:
 *   node scripts/migrate-base64-blobs.mjs [--batch-size 50]
 */
import { PrismaClient } from "../backend/node_modules/@prisma/client/index.js";

async function main() {
  const { getBlobStorage } = await import("../backend/src/lib/blobStorage.ts");
  const { migrateBase64Blobs } = await import("../backend/src/lib/blobMigration.ts");

  const idx = process.argv.indexOf("--batch-size");
  const batchSize = idx >= 0 ? Math.max(1, Number(process.argv[idx + 1]) || 50) : 50;

  const prisma = new PrismaClient();
  try {
    const counts = await migrateBase64Blobs(prisma, getBlobStorage(), batchSize);
    console.log(JSON.stringify(counts));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
