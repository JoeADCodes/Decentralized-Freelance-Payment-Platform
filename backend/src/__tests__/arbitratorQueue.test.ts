import express from "express";
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const arb = "GARBITRATOR1111111111111111111111111111111111111111111111";
  return {
    callerAddress: arb,
    panel: [arb],
    disputes: [] as any[],
    total: 0,
    consensus: { panelVersion: 2, threshold: 2 },
  };
});

const ARBITRATOR = h.panel[0];
const NON_ARBITRATOR = "GOTHER22222222222222222222222222222222222222222222222222";

vi.mock("../middleware/auth", () => ({
  requireAuth: (req: any, res: any, next: any) => {
    req.user = { stellarAddress: h.callerAddress };
    res.locals.stellarAddress = h.callerAddress;
    next();
  },
}));

vi.mock("../lib/arbitratorPanel", () => ({
  getArbitratorPanel: vi.fn(async () => h.panel),
}));

vi.mock("../lib/disputeConfig", () => ({
  fetchDisputeConsensusConfig: vi.fn(async () => h.consensus),
  fetchDisputeEconomics: vi.fn(),
}));

vi.mock("../db", () => ({
  prisma: {
    dispute: {
      findMany: vi.fn(async () => h.disputes),
      count: vi.fn(async () => h.total),
    },
  },
}));

import { disputesRouter } from "../routes/disputes";
import { errorHandler } from "../middleware/errorHandler";
import {
  LoggingEmailProvider,
  notifyArbitratorDisputeAssigned,
  setEmailProvider,
} from "../lib/notifications";

function makeApp() {
  const app = express();
  app.set("json replacer", (_key: string, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  app.use(express.json());
  app.use("/api/disputes", disputesRouter);
  app.use(errorHandler);
  return app;
}

describe("GET /api/disputes/queue (#528)", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = makeApp().listen(0);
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
    h.callerAddress = ARBITRATOR;
    h.panel = [ARBITRATOR];
    h.disputes = [];
    h.total = 0;
  });

  it("rejects callers who are not on the active arbitrator panel with 403", async () => {
    h.callerAddress = NON_ARBITRATOR;
    const res = await fetch(`${baseUrl}/api/disputes/queue`);
    expect(res.status).toBe(403);
  });

  it("returns paginated open disputes with active approval count and caller vote state", async () => {
    h.disputes = [
      {
        id: "disp-1",
        onChainId: 5n,
        jobId: "job-1",
        raisedByAddress: "GCLIENT",
        reason: "Missed deadline",
        status: "UNDER_REVIEW",
        createdAt: new Date("2026-12-01T00:00:00.000Z"),
        approvals: [
          {
            arbitrator: ARBITRATOR,
            panelVersion: 2,
            clientShare: "50",
            freelancerShare: "50",
            createdAt: new Date(),
          },
          {
            arbitrator: "GOLDARBITRATOR",
            panelVersion: 1,
            clientShare: "100",
            freelancerShare: "0",
            createdAt: new Date(),
          },
        ],
        job: {
          id: "job-1",
          title: "Build dashboard",
          escrowId: 11n,
          asset: "USDC",
          totalAmount: "100",
          status: "DISPUTED",
        },
      },
    ];
    h.total = 1;

    const res = await fetch(`${baseUrl}/api/disputes/queue?page=1&limit=10`);
    const body = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect(body.panelVersion).toBe(2);
    expect(body.threshold).toBe(2);
    expect(body.pagination).toEqual({
      total: 1,
      page: 1,
      limit: 10,
      totalPages: 1,
      hasMore: false,
    });
    expect(body.data).toHaveLength(1);
    expect(body.data[0].activeApprovalCount).toBe(1);
    expect(body.data[0].callerHasApproved).toBe(true);
  });
});

describe("notifyArbitratorDisputeAssigned (#528)", () => {
  it("creates deduplicated in-app notifications and emails opted-in arbitrators", async () => {
    const emailer = new LoggingEmailProvider();
    setEmailProvider(emailer);
    const upserts: Array<Record<string, unknown>> = [];

    await notifyArbitratorDisputeAssigned({
      disputeId: "disp-1",
      jobId: "job-1",
      jobTitle: "Build dashboard",
      escrowId: 11n,
      reason: "Work incomplete",
      panel: [ARBITRATOR, ARBITRATOR],
      db: {
        user: {
          findMany: async () => [
            {
              id: "user-arb-1",
              stellarAddress: ARBITRATOR,
              email: "arb@example.com",
              notifyOnDispute: true,
            },
          ],
        },
        notification: {
          upsert: async (args) => {
            upserts.push(args as unknown as Record<string, unknown>);
            return {};
          },
        },
      },
    });

    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toMatchObject({
      where: { dedupeKey: "arbitrator-dispute:disp-1:user-arb-1" },
      create: {
        userId: "user-arb-1",
        jobId: "job-1",
        type: "DISPUTED",
        title: "Dispute assigned for arbitration",
      },
    });
    expect(emailer.sentEmails).toHaveLength(1);
    expect(emailer.sentEmails[0].to).toBe("arb@example.com");
  });
});
