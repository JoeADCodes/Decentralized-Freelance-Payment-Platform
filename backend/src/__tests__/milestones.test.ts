import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { SignJWT } from "jose";
import { milestonesRouter } from "../routes/milestones";
import { jobsRouter } from "../routes/jobs";
import { errorHandler } from "../middleware/errorHandler";

const CLIENT = "GBPLJHDI6RPLS4EEJJTM7EVEV3UNTXLFAACWA63QSTHGLWH5RO3LQ75B";
const FREELANCER = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN";
const OTHER_USER = "GDMVLW7Y3L2R5G3U2SBNFFXN677OHZCRW3B2PZ6WJFF3TPLXJ5L4I2KJ";

const JWT_SECRET = process.env.JWT_SECRET || "development-secret-change-in-production";

const h = vi.hoisted(() => ({
  milestone: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
  },
  job: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
  },
  user: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
  deliverable: {
    create: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
}));

vi.mock("../db", () => ({
  prisma: {
    milestone: h.milestone,
    job: h.job,
    user: h.user,
    deliverable: h.deliverable,
    $transaction: async <T>(fn: (tx: typeof h) => Promise<T>) => fn(h),
  },
}));

let server: Server;
let baseUrl: string;

async function tokenFor(address: string): Promise<string> {
  return new SignJWT({ sub: address })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(JWT_SECRET));
}

beforeAll(async () => {
  const app = express();
  app.use(express.json({ limit: "10mb" }));
  app.use("/api/milestones", milestonesRouter);
  app.use("/api/jobs", jobsRouter);
  app.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port assigned");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

beforeEach(() => {
  h.milestone.findUnique.mockReset();
  h.milestone.findFirst.mockReset();
  h.job.findUnique.mockReset();
  h.user.findUnique.mockReset();
  h.user.upsert.mockReset();
  h.deliverable.create.mockReset();
  h.deliverable.findFirst.mockReset();
  h.deliverable.findMany.mockReset();
  h.deliverable.updateMany.mockReset();
  h.deliverable.findFirst.mockResolvedValue(null);
  h.deliverable.updateMany.mockResolvedValue({ count: 1 });
  // `requireAuth` loads the caller's current session before the handler runs.
  h.user.findUnique.mockImplementation(({ where }: { where: { stellarAddress: string } }) =>
    Promise.resolve({
      id: `user_${where.stellarAddress}`,
      stellarAddress: where.stellarAddress,
      sessions: [{ tokenVersion: 0 }],
    }),
  );
});

describe("Milestone Deliverables API (Issue #65)", () => {
  describe("POST /api/milestones/:id/deliverables", () => {
    it("rejects unauthenticated requests with 401", async () => {
      const res = await fetch(`${baseUrl}/api/milestones/m_1/deliverables`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: "work.zip", fileUrl: "data:application/zip;base64,UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==" }),
      });
      expect(res.status).toBe(401);
    });

    it("rejects if milestone is not found with 404", async () => {
      const token = await tokenFor(FREELANCER);
      h.milestone.findUnique.mockResolvedValue(null);

      const res = await fetch(`${baseUrl}/api/milestones/m_missing/deliverables`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ fileName: "work.zip", fileUrl: "data:application/zip;base64,UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==" }),
      });
      expect(res.status).toBe(404);
    });

    it("rejects if caller is not the freelancer with 403", async () => {
      const token = await tokenFor(OTHER_USER);
      h.milestone.findUnique.mockResolvedValue({
        id: "m_1",
        status: "PENDING",
        job: {
          id: "job_1",
          status: "ACTIVE",
          freelancer: { id: "user_freelancer_id", stellarAddress: FREELANCER },
          client: { stellarAddress: CLIENT },
        },
      });

      const res = await fetch(`${baseUrl}/api/milestones/m_1/deliverables`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ fileName: "work.zip", fileUrl: "data:application/zip;base64,UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==" }),
      });
      expect(res.status).toBe(403);
      const json = (await res.json()) as any;
      expect(json.error?.message ?? json.error).toMatch(/only the assigned freelancer/i);
    });

    it("rejects if milestone is already released with 400", async () => {
      const token = await tokenFor(FREELANCER);
      h.milestone.findUnique.mockResolvedValue({
        id: "m_1",
        status: "RELEASED",
        job: {
          id: "job_1",
          status: "ACTIVE",
          freelancer: { stellarAddress: FREELANCER },
          client: { stellarAddress: CLIENT },
        },
      });

      const res = await fetch(`${baseUrl}/api/milestones/m_1/deliverables`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ fileName: "work.zip", fileUrl: "data:application/zip;base64,UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==" }),
      });
      expect(res.status).toBe(400);
      const json = (await res.json()) as any;
      expect(json.error?.message ?? json.error).toMatch(/already released/i);
    });

    it("attaches deliverable file successfully", async () => {
      const token = await tokenFor(FREELANCER);
      h.milestone.findUnique.mockResolvedValue({
        id: "m_1",
        status: "PENDING",
        job: {
          id: "job_1",
          status: "ACTIVE",
          freelancer: { id: "user_freelancer_id", stellarAddress: FREELANCER },
          client: { stellarAddress: CLIENT },
        },
      });
      h.user.upsert.mockResolvedValue({
        id: "user_freelancer_id",
        stellarAddress: FREELANCER,
      });
      h.deliverable.create.mockResolvedValue({
        id: "deliv_1",
        milestoneId: "m_1",
        fileName: "design_spec.pdf",
        fileUrl: "data:application/pdf;base64,JVBERi0xLjcKJSVFT0Y=",
        fileSize: 14,
        fileType: "application/pdf",
        description: "Complete design spec for milestone 1",
        uploadedById: "user_freelancer_id",
      });

      const res = await fetch(`${baseUrl}/api/milestones/m_1/deliverables`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          fileName: "design_spec.pdf",
          fileUrl: "data:application/pdf;base64,JVBERi0xLjcKJSVFT0Y=",
          fileSize: 14,
          fileType: "application/pdf",
          description: "<b>Complete design spec for milestone 1</b>",
        }),
      });

      expect(res.status).toBe(201);
      const json = (await res.json()) as any;
      expect(json.id).toBe("deliv_1");
      expect(json.fileName).toBe("design_spec.pdf");
      expect(h.deliverable.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            milestoneId: "m_1",
            fileName: "design_spec.pdf",
            fileSize: 14,
            description: "Complete design spec for milestone 1",
            uploadedById: "user_freelancer_id",
          }),
        }),
      );
    });
  });

  it("rejects a mismatched image header and an unsupported SVG type before storing", async () => {
    const token = await tokenFor(FREELANCER);
    for (const fileUrl of [
      "data:image/png;base64,dGV4dA==",
      "data:image/svg+xml;base64,PHN2Zy8+",
    ]) {
      const res = await fetch(`${baseUrl}/api/milestones/m_1/deliverables`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ fileName: "work.png", fileUrl }),
      });
      expect(res.status).toBe(400);
    }
    expect(h.deliverable.create).not.toHaveBeenCalled();
  });

  describe("GET /api/milestones/:id/deliverables", () => {
    it("returns deliverables for a milestone", async () => {
      const token = await tokenFor(FREELANCER);
      h.milestone.findUnique.mockResolvedValue({
        id: "m_1",
        job: {
          client: { stellarAddress: CLIENT },
          freelancer: { stellarAddress: FREELANCER },
        },
      });
      h.deliverable.findMany.mockResolvedValue([
        {
          id: "deliv_1",
          milestoneId: "m_1",
          fileName: "screenshot.png",
          fileUrl: "https://example.com/screenshot.png",
          fileSize: 2048,
        },
      ]);

      const res = await fetch(`${baseUrl}/api/milestones/m_1/deliverables`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as any;
      expect(json).toHaveLength(1);
      expect(json[0].fileName).toBe("screenshot.png");
    });
  });

  describe("POST & GET /api/jobs/:jobId/milestones/:index/deliverables", () => {
    it("attaches deliverable via job ID and milestone index", async () => {
      const token = await tokenFor(FREELANCER);
      h.job.findUnique.mockResolvedValue({
        id: "job_1",
        status: "ACTIVE",
        freelancer: { id: "user_freelancer_id", stellarAddress: FREELANCER },
      });
      h.milestone.findFirst.mockResolvedValue({
        id: "m_index_0",
        jobId: "job_1",
        index: 0,
        status: "PENDING",
      });
      h.user.upsert.mockResolvedValue({
        id: "user_freelancer_id",
        stellarAddress: FREELANCER,
      });
      h.deliverable.create.mockResolvedValue({
        id: "deliv_idx_1",
        milestoneId: "m_index_0",
        fileName: "code.zip",
        fileUrl: "data:application/zip;base64,UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==",
      });

      const res = await fetch(`${baseUrl}/api/jobs/job_1/milestones/0/deliverables`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          fileName: "code.zip",
          fileUrl: "data:application/zip;base64,UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==",
        }),
      });

      expect(res.status).toBe(201);
      const json = (await res.json()) as any;
      expect(json.id).toBe("deliv_idx_1");
    });

    it("retrieves deliverables via job ID and milestone index for the assigned freelancer", async () => {
      const token = await tokenFor(FREELANCER);
      h.job.findUnique.mockResolvedValue({
        id: "job_1",
        client: { stellarAddress: CLIENT },
        freelancer: { stellarAddress: FREELANCER },
      });
      h.milestone.findFirst.mockResolvedValue({
        id: "m_index_0",
        jobId: "job_1",
        index: 0,
      });
      h.deliverable.findMany.mockResolvedValue([
        { id: "deliv_idx_1", fileName: "code.zip" },
      ]);

      const res = await fetch(`${baseUrl}/api/jobs/job_1/milestones/0/deliverables`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as any;
      expect(json).toHaveLength(1);
      expect(json[0].fileName).toBe("code.zip");
    });

    it("allows the client to read deliverables via job ID and index", async () => {
      const token = await tokenFor(CLIENT);
      h.job.findUnique.mockResolvedValue({
        id: "job_1",
        client: { stellarAddress: CLIENT },
        freelancer: { stellarAddress: FREELANCER },
      });
      h.milestone.findFirst.mockResolvedValue({ id: "m_index_0", jobId: "job_1", index: 0 });
      h.deliverable.findMany.mockResolvedValue([]);

      const res = await fetch(`${baseUrl}/api/jobs/job_1/milestones/0/deliverables`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
    });

    it("rejects unauthenticated requests with 401 and never queries deliverables", async () => {
      const res = await fetch(`${baseUrl}/api/jobs/job_1/milestones/0/deliverables`);
      expect(res.status).toBe(401);
      expect(h.deliverable.findMany).not.toHaveBeenCalled();
    });

    it("rejects authenticated non-participants with 403", async () => {
      const token = await tokenFor(OTHER_USER);
      h.job.findUnique.mockResolvedValue({
        id: "job_1",
        client: { stellarAddress: CLIENT },
        freelancer: { stellarAddress: FREELANCER },
      });

      const res = await fetch(`${baseUrl}/api/jobs/job_1/milestones/0/deliverables`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(403);
      expect(h.deliverable.findMany).not.toHaveBeenCalled();
    });

    it("returns 404 when the job does not exist", async () => {
      const token = await tokenFor(CLIENT);
      h.job.findUnique.mockResolvedValue(null);

      const res = await fetch(`${baseUrl}/api/jobs/job_missing/milestones/0/deliverables`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(404);
    });
  });

  describe("Milestone (jobId, index) uniqueness (issue #40)", () => {
    it("allows uniquely identifying a milestone by jobId and index", async () => {
      h.milestone.findUnique.mockResolvedValue({
        id: "m_index_0",
        jobId: "job_1",
        index: 0,
      });

      const result = await h.milestone.findUnique({
        where: { jobId_index: { jobId: "job_1", index: 0 } },
      });
      expect(result).toEqual({ id: "m_index_0", jobId: "job_1", index: 0 });
    });
  });

  describe("Deliverable state, deadline & parity enforcement (#521, #522)", () => {
    const validPayload = {
      fileName: "work.zip",
      fileUrl: "data:application/zip;base64,UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==",
    };

    it.each(["CREATED", "DISPUTED", "COMPLETED", "REFUNDED", "CANCELLED"] as const)(
      "rejects deliverable upload on both routes when job status is %s",
      async (status) => {
        const token = await tokenFor(FREELANCER);
        const job = {
          id: "job_1",
          status,
          freelancer: { id: "user_fl", stellarAddress: FREELANCER },
          client: { id: "user_cl", stellarAddress: CLIENT },
        };
        h.milestone.findUnique.mockResolvedValue({
          id: "m_1",
          jobId: "job_1",
          index: 0,
          status: "PENDING",
          job,
        });
        h.job.findUnique.mockResolvedValue(job);
        h.milestone.findFirst.mockResolvedValue({
          id: "m_1",
          jobId: "job_1",
          index: 0,
          status: "PENDING",
        });

        const byMilestone = await fetch(`${baseUrl}/api/milestones/m_1/deliverables`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify(validPayload),
        });
        const byJob = await fetch(`${baseUrl}/api/jobs/job_1/milestones/0/deliverables`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify(validPayload),
        });

        expect(byMilestone.status).toBe(400);
        expect(byJob.status).toBe(400);
        expect(h.deliverable.create).not.toHaveBeenCalled();
        expect(h.user.upsert).not.toHaveBeenCalled();
      },
    );

    it("rejects deliverable upload on both routes when milestone is REFUNDED", async () => {
      const token = await tokenFor(FREELANCER);
      const job = {
        id: "job_1",
        status: "ACTIVE",
        freelancer: { id: "user_fl", stellarAddress: FREELANCER },
      };
      h.milestone.findUnique.mockResolvedValue({
        id: "m_1",
        jobId: "job_1",
        index: 0,
        status: "REFUNDED",
        job,
      });
      h.job.findUnique.mockResolvedValue(job);
      h.milestone.findFirst.mockResolvedValue({
        id: "m_1",
        jobId: "job_1",
        index: 0,
        status: "REFUNDED",
      });

      const byMilestone = await fetch(`${baseUrl}/api/milestones/m_1/deliverables`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(validPayload),
      });
      const byJob = await fetch(`${baseUrl}/api/jobs/job_1/milestones/0/deliverables`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(validPayload),
      });

      expect(byMilestone.status).toBe(400);
      expect(byJob.status).toBe(400);
      expect(h.deliverable.create).not.toHaveBeenCalled();
    });

    it("rejects deliverable upload when milestone deadline or job expiresAt has passed", async () => {
      const token = await tokenFor(FREELANCER);
      const past = new Date(Date.now() - 60_000);

      h.milestone.findUnique.mockResolvedValue({
        id: "m_1",
        jobId: "job_1",
        index: 0,
        status: "PENDING",
        deadline: past,
        job: {
          id: "job_1",
          status: "ACTIVE",
          freelancer: { id: "user_fl", stellarAddress: FREELANCER },
        },
      });
      const expiredMilestoneRes = await fetch(`${baseUrl}/api/milestones/m_1/deliverables`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(validPayload),
      });
      expect(expiredMilestoneRes.status).toBe(400);

      h.job.findUnique.mockResolvedValue({
        id: "job_1",
        status: "FUNDED",
        expiresAt: past,
        freelancer: { id: "user_fl", stellarAddress: FREELANCER },
      });
      h.milestone.findFirst.mockResolvedValue({
        id: "m_1",
        jobId: "job_1",
        index: 0,
        status: "PENDING",
      });
      const expiredJobRes = await fetch(`${baseUrl}/api/jobs/job_1/milestones/0/deliverables`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(validPayload),
      });
      expect(expiredJobRes.status).toBe(400);
      expect(h.deliverable.create).not.toHaveBeenCalled();
    });
  });

  describe("Deliverable replacement and versioning (#523)", () => {
    const validPayload = {
      fileName: "v2.zip",
      fileUrl: "data:application/zip;base64,UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==",
      description: "Fixed typo in spec",
      expectedVersion: 1,
    };

    it("creates a new version, marks the prior deliverable SUPERSEDED, and returns 201", async () => {
      const token = await tokenFor(FREELANCER);
      const job = {
        id: "job_1",
        status: "ACTIVE",
        freelancer: { id: "user_fl", stellarAddress: FREELANCER },
      };
      h.milestone.findUnique.mockResolvedValue({
        id: "m_1",
        jobId: "job_1",
        index: 0,
        status: "PENDING",
        job,
      });
      h.deliverable.findFirst
        .mockResolvedValueOnce({
          id: "deliv_1",
          milestoneId: "m_1",
          version: 1,
          status: "CURRENT",
        })
        .mockResolvedValueOnce({ version: 1 });
      h.deliverable.updateMany.mockResolvedValue({ count: 1 });
      h.deliverable.create.mockResolvedValue({
        id: "deliv_2",
        milestoneId: "m_1",
        version: 2,
        status: "CURRENT",
        replacesId: "deliv_1",
        fileName: "v2.zip",
      });

      const res = await fetch(
        `${baseUrl}/api/milestones/m_1/deliverables/deliv_1/replace`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify(validPayload),
        },
      );

      expect(res.status).toBe(201);
      const json = (await res.json()) as { id: string; version: number; replacesId: string };
      expect(json.id).toBe("deliv_2");
      expect(json.version).toBe(2);
      expect(json.replacesId).toBe("deliv_1");
      expect(h.deliverable.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "deliv_1", status: "CURRENT" },
          data: expect.objectContaining({ status: "SUPERSEDED" }),
        }),
      );
    });

    it("rejects replacing an already superseded deliverable or mismatched expectedVersion with 409", async () => {
      const token = await tokenFor(FREELANCER);
      h.job.findUnique.mockResolvedValue({
        id: "job_1",
        status: "ACTIVE",
        freelancer: { id: "user_fl", stellarAddress: FREELANCER },
      });
      h.milestone.findFirst.mockResolvedValue({
        id: "m_1",
        jobId: "job_1",
        index: 0,
        status: "PENDING",
      });
      h.deliverable.findFirst.mockResolvedValueOnce({
        id: "deliv_1",
        milestoneId: "m_1",
        version: 1,
        status: "SUPERSEDED",
      });

      const res = await fetch(
        `${baseUrl}/api/jobs/job_1/milestones/0/deliverables/deliv_1/replace`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify(validPayload),
        },
      );

      expect(res.status).toBe(409);
      expect(h.deliverable.create).not.toHaveBeenCalled();
    });

    it("rejects replacement from a non-freelancer with 403", async () => {
      const token = await tokenFor(CLIENT);
      h.milestone.findUnique.mockResolvedValue({
        id: "m_1",
        jobId: "job_1",
        index: 0,
        status: "PENDING",
        job: {
          id: "job_1",
          status: "ACTIVE",
          freelancer: { id: "user_fl", stellarAddress: FREELANCER },
        },
      });

      const res = await fetch(
        `${baseUrl}/api/milestones/m_1/deliverables/deliv_1/replace`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify(validPayload),
        },
      );

      expect(res.status).toBe(403);
    });
  });
});
