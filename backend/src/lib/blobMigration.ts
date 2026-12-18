/**
 * blobMigration.ts
 *
 * Bounded backfill helper that moves legacy `data:` URLs stored in
 * `DisputeEvidence.fileUrl` and `Deliverable.fileUrl` into out-of-line
 * `BlobStorage` and replaces the DB column with a `blob://<key>` URI (#535).
 */

import {
  buildContentAddressedKey,
  toBlobUri,
  type BlobStorage,
} from "./blobStorage";

export interface MigrationCounts {
  evidenceMigrated: number;
  deliverablesMigrated: number;
  skipped: number;
}

function decodeDataUrl(value: string): { buffer: Buffer; contentType: string } | null {
  if (!value.startsWith("data:")) return null;
  const comma = value.indexOf(",");
  if (comma < 0) return null;
  const meta = value.slice(5, comma);
  const payload = value.slice(comma + 1);
  const parts = meta.split(";");
  const contentType = parts[0] || "application/octet-stream";
  try {
    const buffer = parts.includes("base64")
      ? Buffer.from(payload, "base64")
      : Buffer.from(decodeURIComponent(payload), "utf8");
    return { buffer, contentType };
  } catch {
    return null;
  }
}

export async function migrateBase64Blobs(
  db: {
    disputeEvidence: {
      findMany(args: unknown): Promise<Array<{ id: string; disputeId: string; fileUrl: string | null }>>;
      update(args: unknown): Promise<unknown>;
    };
    deliverable: {
      findMany(args: unknown): Promise<Array<{ id: string; milestoneId: string; fileUrl: string }>>;
      update(args: unknown): Promise<unknown>;
    };
  },
  storage: BlobStorage,
  batchSize = 50,
): Promise<MigrationCounts> {
  let evidenceMigrated = 0;
  let deliverablesMigrated = 0;
  let skipped = 0;

  const evidenceRows = await db.disputeEvidence.findMany({
    where: { fileUrl: { startsWith: "data:" } },
    select: { id: true, disputeId: true, fileUrl: true },
    take: batchSize,
  });

  for (const row of evidenceRows) {
    const parsed = row.fileUrl ? decodeDataUrl(row.fileUrl) : null;
    if (!parsed) {
      skipped += 1;
      continue;
    }
    const { key } = buildContentAddressedKey(`evidence/${row.disputeId}`, parsed.buffer);
    const stored = await storage.put(key, parsed.buffer, parsed.contentType);
    await db.disputeEvidence.update({
      where: { id: row.id },
      data: {
        fileUrl: toBlobUri(stored.key),
        fileSize: stored.size,
        fileType: stored.contentType,
        checksum: stored.sha256,
      },
    });
    evidenceMigrated += 1;
  }

  const deliverableRows = await db.deliverable.findMany({
    where: { fileUrl: { startsWith: "data:" } },
    select: { id: true, milestoneId: true, fileUrl: true },
    take: batchSize,
  });

  for (const row of deliverableRows) {
    const parsed = decodeDataUrl(row.fileUrl);
    if (!parsed) {
      skipped += 1;
      continue;
    }
    const { key } = buildContentAddressedKey(`deliverables/${row.milestoneId}`, parsed.buffer);
    const stored = await storage.put(key, parsed.buffer, parsed.contentType);
    await db.deliverable.update({
      where: { id: row.id },
      data: {
        fileUrl: toBlobUri(stored.key),
        fileSize: stored.size,
        fileType: stored.contentType,
      },
    });
    deliverablesMigrated += 1;
  }

  return { evidenceMigrated, deliverablesMigrated, skipped };
}
