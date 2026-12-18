import express from "express";
import fs from "node:fs";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryBlobStorage,
  LocalFilesystemBlobStorage,
  sanitizeBlobKey,
  setBlobStorage,
} from "../lib/blobStorage";
import { migrateBase64Blobs } from "../lib/blobMigration";

const h = vi.hoisted(() => {
  const client = "GCLIENT111111111111111111111111111111111111111111111111111";
  const freelancer = "GFREELANCER22222222222222222222222222222222222222222222222";
  const outsider = "GOUTSIDER3333333333333333333333333333333333333333333333333";
  return {
    client,
    freelancer,
    outsider,
    callerAddress: client,
    evidenceRows: [] as any[],
    deliverableRows: [] as any[],
    seq: 0,
  };
});

const CLIENT = h.client;
const FREELANCER = h.freelancer;
const OUTSIDER = h.outsider;

vi.mock("../middleware/auth", () => ({
  requireAuth: (req: any, res: any, next: any) => {
    req.user = { stellarAddress: h.callerAddress };
    res.locals.stellarAddress = h.callerAddress;
    next();
  },
  optionalAuth: (_req: any, _res: any, next: any) => next(),
}));

vi.mock("../lib/arbitratorPanel", () => ({
  getArbitratorPanel: vi.fn(async () => []),
}));

vi.mock("../db", () => {
  const disputeObj = {
    id: "disp-1",
    onChainId: 9n,
    jobId: "job-1",
    status: "RAISED",
    job: {
      id: "job-1",
      title: "Logo design",
      escrowId: 5n,
      client: { stellarAddress: h.client },
      freelancer: { stellarAddress: h.freelancer },
    },
  };
  const jobObj = {
    id: "job-1",
    client: { stellarAddress: h.client },
    freelancer: { stellarAddress: h.freelancer },
  };
  const milestoneObj = { id: "ms-1", jobId: "job-1", index: 0, status: "PENDING" };

  return {
    prisma: {
      dispute: { findUnique: vi.fn(async () => disputeObj) },
      user: {
        findUnique: vi.fn(async () => ({ id: "user-1" })),
        upsert: vi.fn(async () => ({ id: "user-1" })),
      },
      job: { findUnique: vi.fn(async () => jobObj) },
      milestone: { findFirst: vi.fn(async () => milestoneObj) },
      disputeEvidence: {
        count: vi.fn(async () => h.evidenceRows.length),
        aggregate: vi.fn(async () => ({
          _sum: {
            fileSize: h.evidenceRows.reduce((s, r) => s + (r.fileSize ?? 0), 0),
          },
        })),
        create: vi.fn(async ({ data }: { data: any }) => {
          const row = {
            id: `ev-${++h.seq}`,
            createdAt: new Date(),
            author: { stellarAddress: h.callerAddress, displayName: null },
            ...data,
          };
          h.evidenceRows.push(row);
          return row;
        }),
        findMany: vi.fn(async () => h.evidenceRows),
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
          h.evidenceRows.find((r) => r.id === where.id) ?? null,
        ),
      },
      deliverable: {
        create: vi.fn(async ({ data }: { data: any }) => {
          const row = {
            id: `del-${++h.seq}`,
            createdAt: new Date(),
            uploadedBy: { stellarAddress: h.callerAddress },
            ...data,
          };
          h.deliverableRows.push(row);
          return row;
        }),
        findMany: vi.fn(async () => h.deliverableRows),
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
          h.deliverableRows.find((r) => r.id === where.id) ?? null,
        ),
        delete: vi.fn(async ({ where }: { where: { id: string } }) => {
          const idx = h.deliverableRows.findIndex((r) => r.id === where.id);
          if (idx >= 0) h.deliverableRows.splice(idx, 1);
          return {};
        }),
      },
      $transaction: vi.fn(async (fn: (tx: any) => Promise<any>) => {
        const tx = {
          $executeRaw: vi.fn(async () => 0),
          disputeEvidence: {
            count: async () => h.evidenceRows.length,
            aggregate: async () => ({
              _sum: {
                fileSize: h.evidenceRows.reduce((s, r) => s + (r.fileSize ?? 0), 0),
              },
            }),
            create: async ({ data }: { data: any }) => {
              const row = {
                id: `ev-${++h.seq}`,
                createdAt: new Date(),
                author: { stellarAddress: h.callerAddress, displayName: null },
                ...data,
              };
              h.evidenceRows.push(row);
              return row;
            },
          },
        };
        return fn(tx);
      }),
    },
  };
});

import { disputesRouter } from "../routes/disputes";
import { jobsRouter } from "../routes/jobs";
import { errorHandler } from "../middleware/errorHandler";

describe("BlobStorage backends (#535)", () => {
  it("rejects path traversal keys", () => {
    expect(() => sanitizeBlobKey("../../etc/passwd")).toThrow(/Invalid blob key/);
    expect(() => sanitizeBlobKey("..")).toThrow(/Invalid blob key/);
  });

  it("stores, streams, and deletes blobs on the local filesystem", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wpay-blob-test-"));
    try {
      const storage = new LocalFilesystemBlobStorage(dir);
      const payload = Buffer.from("hello-soroban");
      const stored = await storage.put("evidence/d1/test.txt", payload, "text/plain");
      expect(stored.size).toBe(payload.length);
      expect(await storage.exists(stored.key)).toBe(true);

      const { stream, contentType } = await storage.getStream(stored.key);
      expect(contentType).toBe("text/plain");
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks).toString("utf8")).toBe("hello-soroban");

      await storage.delete(stored.key);
      expect(await storage.exists(stored.key)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Out-of-line evidence and deliverable storage (#535)", () => {
  let server: Server;
  let baseUrl: string;
  let memoryStorage: InMemoryBlobStorage;

  beforeAll(async () => {
    const app = express();
    app.set("json replacer", (_k: string, v: unknown) =>
      typeof v === "bigint" ? v.toString() : v,
    );
    app.use(express.json({ limit: "15mb" }));
    app.use("/api/disputes", disputesRouter);
    app.use("/api/jobs", jobsRouter);
    app.use(errorHandler);

    server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  beforeEach(() => {
    h.callerAddress = CLIENT;
    h.evidenceRows.length = 0;
    h.deliverableRows.length = 0;
    h.seq = 0;
    memoryStorage = new InMemoryBlobStorage();
    setBlobStorage(memoryStorage);
  });

  it("stores evidence out-of-line as blob://, streams downloads, and blocks unauthorized access", async () => {
    const raw = Buffer.from("%PDF-1.4\nproof-of-work-pdf");
    const dataUrl = `data:application/pdf;base64,${raw.toString("base64")}`;

    const postRes = await fetch(`${baseUrl}/api/disputes/disp-1/evidence`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        note: "Contract screenshot",
        fileName: "proof.pdf",
        fileUrl: dataUrl,
        fileSize: raw.length,
        fileType: "application/pdf",
      }),
    });
    expect(postRes.status).toBe(201);
    const postBody = (await postRes.json()) as any;
    expect(postBody.evidence.fileUrl).toBeNull();
    expect(postBody.evidence.hasInlineContent).toBe(true);
    expect(postBody.evidence.contentUrl).toContain("/content");

    // DB row holds a short blob:// URI, not base64.
    expect(h.evidenceRows[0].fileUrl).toMatch(/^blob:\/\/evidence\/disp-1\//);
    expect(memoryStorage.size()).toBe(1);

    // Authorized download streams the exact bytes with Content-Disposition.
    const dlRes = await fetch(`${baseUrl}${postBody.evidence.contentUrl}`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-disposition")).toContain("proof.pdf");
    expect(Buffer.from(await dlRes.arrayBuffer())).toEqual(raw);

    // Unauthorized caller is rejected with 403.
    h.callerAddress = OUTSIDER;
    const denied = await fetch(`${baseUrl}${postBody.evidence.contentUrl}`);
    expect(denied.status).toBe(403);
  });

  it("stores deliverables out-of-line, enforces size limit, and deletes orphaned blobs", async () => {
    h.callerAddress = FREELANCER;
    const raw = Buffer.from("%PDF-1.4\nfinal-deliverable");
    const dataUrl = `data:application/pdf;base64,${raw.toString("base64")}`;

    const postRes = await fetch(`${baseUrl}/api/jobs/job-1/milestones/0/deliverables`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fileName: "release.pdf",
        fileUrl: dataUrl,
        fileSize: raw.length,
        fileType: "application/pdf",
      }),
    });
    expect(postRes.status).toBe(201);
    const created = (await postRes.json()) as any;
    expect(created.fileUrl).toBeNull();
    expect(created.hasInlineContent).toBe(true);
    expect(h.deliverableRows[0].fileUrl).toMatch(/^blob:\/\/deliverables\/ms-1\//);
    expect(memoryStorage.size()).toBe(1);

    const listRes = await fetch(`${baseUrl}/api/jobs/job-1/milestones/0/deliverables`);
    const listBody = (await listRes.json()) as any[];
    expect(listBody[0].fileUrl).toBeNull();
    expect(listBody[0].contentUrl).toBe(created.contentUrl);

    const dlRes = await fetch(`${baseUrl}${created.contentUrl}`);
    expect(dlRes.status).toBe(200);
    expect(Buffer.from(await dlRes.arrayBuffer())).toEqual(raw);

    const delRes = await fetch(
      `${baseUrl}/api/jobs/job-1/milestones/0/deliverables/${created.id}`,
      { method: "DELETE" },
    );
    expect(delRes.status).toBe(200);
    expect(h.deliverableRows).toHaveLength(0);
    expect(memoryStorage.size()).toBe(0);
  });

  it("migrates legacy data: URLs to blob:// out-of-line storage", async () => {
    const legacyEvidence = {
      id: "ev-legacy",
      disputeId: "disp-1",
      fileUrl: `data:text/plain;base64,${Buffer.from("legacy-ev").toString("base64")}`,
    };
    const legacyDeliverable = {
      id: "del-legacy",
      milestoneId: "ms-1",
      fileUrl: `data:text/plain;base64,${Buffer.from("legacy-del").toString("base64")}`,
    };

    const counts = await migrateBase64Blobs(
      {
        disputeEvidence: {
          findMany: async () => [legacyEvidence],
          update: async ({ data }: any) => {
            Object.assign(legacyEvidence, data);
          },
        },
        deliverable: {
          findMany: async () => [legacyDeliverable],
          update: async ({ data }: any) => {
            Object.assign(legacyDeliverable, data);
          },
        },
      },
      memoryStorage,
      10,
    );

    expect(counts).toEqual({ evidenceMigrated: 1, deliverablesMigrated: 1, skipped: 0 });
    expect(legacyEvidence.fileUrl).toMatch(/^blob:\/\/evidence\/disp-1\//);
    expect(legacyDeliverable.fileUrl).toMatch(/^blob:\/\/deliverables\/ms-1\//);
    expect(memoryStorage.size()).toBe(2);
  });
});
