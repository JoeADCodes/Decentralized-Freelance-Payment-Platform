import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { freelancerDirectoryCache, invalidateFreelancerDirectory } from "../lib/cache";

interface FakeUser {
  id: string;
  stellarAddress: string;
  displayName: string | null;
  bio: string | null;
  createdAt: Date;
  ratingsReceived: {
    score: number;
    job?: { totalAmount: string; status: string; escrowId: bigint | null };
  }[];
  jobsAsFreelancer: { id: string; status: string }[];
}

let fakeUsers: FakeUser[] = [];

const h = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  count: vi.fn(),
}));

vi.mock("../db", () => {
  return {
    prisma: {
      user: {
        count: h.count,
        findUnique: vi.fn(async ({ where }: { where: { stellarAddress: string } }) => {
          const user = fakeUsers.find((u) => u.stellarAddress === where.stellarAddress);
          if (!user) return null;
          return {
            ...user,
            _count: {
              jobsAsFreelancer: user.jobsAsFreelancer.length,
              jobsAsClient: 0,
            },
          };
        }),
      },
      $queryRaw: h.queryRaw,
      authNonce: {
        findUnique: vi.fn(),
        upsert: vi.fn(),
        delete: vi.fn(),
        deleteMany: vi.fn(),
      },
    },
  };
});

describe("GET /api/users/freelancers (#68)", () => {
  let baseUrl: string;
  let server: Server;

  beforeAll(async () => {
    const { usersRouter } = await import("../routes/users");
    const { errorHandler } = await import("../middleware/errorHandler");

    const app = express();
    app.use(express.json());
    app.use("/api/users", usersRouter);
    app.use(errorHandler);

    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port assigned");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  beforeEach(() => {
    // The route caches successful directory pages for 60s; a test must not see
    // a page another test populated.
    freelancerDirectoryCache.clear();
    h.count.mockClear();
    h.queryRaw.mockClear();
    fakeUsers = [
      {
        id: "user-1",
        stellarAddress: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
        displayName: "Alice Developer",
        bio: "Fullstack web3 and Soroban developer",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        ratingsReceived: [{ score: 5 }, { score: 4 }], // avg: 4.5
        jobsAsFreelancer: [{ id: "job-1", status: "COMPLETED" }, { id: "job-2", status: "ACTIVE" }],
      },
      {
        id: "user-2",
        stellarAddress: "GBPLJHDI6RPLS4EEJJTM7EVEV3UNTXLFAACWA63QSTHGLWH5RO3LQ75B",
        displayName: "Bob Designer",
        bio: "UI/UX designer with Stellar experience",
        createdAt: new Date("2026-02-01T00:00:00Z"),
        ratingsReceived: [{ score: 5 }, { score: 5 }, { score: 5 }], // avg: 5.0
        jobsAsFreelancer: [
          { id: "job-3", status: "COMPLETED" },
          { id: "job-4", status: "COMPLETED" },
          { id: "job-5", status: "COMPLETED" },
        ],
      },
      {
        id: "user-3",
        stellarAddress: "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN",
        displayName: "Charlie Junior",
        bio: "Junior Rust programmer",
        createdAt: new Date("2026-03-01T00:00:00Z"),
        ratingsReceived: [], // avg: 0
        jobsAsFreelancer: [],
      },
    ];

    h.count.mockImplementation(async ({ where }: {
      where?: { OR?: Array<{ stellarAddress?: { contains: string }; displayName?: { contains: string }; bio?: { contains: string } }> };
    }) => {
      if (!where?.OR) return fakeUsers.length;
      return fakeUsers.filter((user) =>
        where.OR!.some((clause) =>
          Object.values(clause).some((value) => {
            const text = value?.contains.toLowerCase();
            return text
              ? [user.stellarAddress, user.displayName, user.bio]
                  .some((field) => field?.toLowerCase().includes(text))
              : false;
          }),
        ),
      ).length;
    });
    h.queryRaw.mockImplementation(async (query: { sql: string; values: unknown[] }) => {
      let users = [...fakeUsers];
      if (query.sql.includes("ILIKE")) {
        const term = String(query.values[0]).replaceAll("%", "").toLowerCase();
        users = users.filter((user) =>
          [user.stellarAddress, user.displayName, user.bio]
            .some((field) => field?.toLowerCase().includes(term)),
        );
      }

      const weightedStats = (user: FakeUser) => {
        let totalScore = 0n;
        let totalWeight = 0n;
        let count = 0;
        for (const rating of user.ratingsReceived) {
          const job = rating.job ?? { totalAmount: "100", status: "COMPLETED", escrowId: 1n };
          if (job.status !== "COMPLETED" || job.escrowId === null) continue;
          const amount = Number(job.totalAmount);
          const weight = BigInt(Math.trunc(amount * 10_000_000));
          if (weight <= 0n) continue;
          totalScore += BigInt(rating.score) * weight;
          totalWeight += weight;
          count += 1;
        }
        return {
          averageScore: totalWeight > 0n ? Number(totalScore) / Number(totalWeight) : 0,
          totalRatings: count,
        };
      };

      const direction = query.sql.match(/"(?:completedJobsCount|createdAt|averageScore)" (ASC|DESC)/i)?.[1].toLowerCase() === "asc" ? 1 : -1;
      if (query.sql.includes('"completedJobsCount"')) {
        users.sort((a, b) => direction * (
          a.jobsAsFreelancer.filter((job) => job.status === "COMPLETED").length -
          b.jobsAsFreelancer.filter((job) => job.status === "COMPLETED").length
        ));
      } else if (query.sql.includes('"createdAt" ASC')) {
        users.sort((a, b) => direction * (a.createdAt.getTime() - b.createdAt.getTime()));
      } else {
        users.sort((a, b) => direction * (weightedStats(a).averageScore - weightedStats(b).averageScore));
      }

      const limit = Number(query.values.at(-2));
      const offset = Number(query.values.at(-1));
      return users.slice(offset, offset + limit).map((user) => {
        const stats = weightedStats(user);
        return {
          id: user.id,
          stellarAddress: user.stellarAddress,
          displayName: user.displayName,
          bio: user.bio,
          createdAt: user.createdAt,
          averageScore: stats.averageScore,
          totalRatings: stats.totalRatings,
          completedJobsCount: user.jobsAsFreelancer.filter((job) => job.status === "COMPLETED").length,
          totalJobsCount: user.jobsAsFreelancer.length,
        };
      });
    });
  });

interface FreelancerDirectoryResponse {
  freelancers: Array<{
    id: string;
    stellarAddress: string;
    displayName: string | null;
    bio: string | null;
    createdAt: string;
    averageScore: number;
    totalRatings: number;
    completedJobsCount: number;
    totalJobsCount: number;
  }>;
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

  it("lists all freelancers with their reputation score and completed jobs", async () => {
    const res = await fetch(`${baseUrl}/api/users/freelancers`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as FreelancerDirectoryResponse;
    expect(data.total).toBe(3);
    expect(data.freelancers).toHaveLength(3);

    // Default sorting is by reputation desc: Bob (5.0) then Alice (4.5) then Charlie (0)
    expect(data.freelancers[0].displayName).toBe("Bob Designer");
    expect(data.freelancers[0].averageScore).toBe(5);
    expect(data.freelancers[0].totalRatings).toBe(3);
    expect(data.freelancers[0].completedJobsCount).toBe(3);

    expect(data.freelancers[1].displayName).toBe("Alice Developer");
    expect(data.freelancers[1].averageScore).toBe(4.5);
    expect(data.freelancers[1].totalRatings).toBe(2);
    expect(data.freelancers[1].completedJobsCount).toBe(1);

    expect(data.freelancers[2].displayName).toBe("Charlie Junior");
    expect(data.freelancers[2].averageScore).toBe(0);
    expect(data.freelancers[2].totalRatings).toBe(0);
    expect(data.freelancers[2].completedJobsCount).toBe(0);
  });

  it("supports sorting by reputation ascending", async () => {
    const res = await fetch(`${baseUrl}/api/users/freelancers?sortBy=reputation&sortOrder=asc`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as FreelancerDirectoryResponse;
    expect(data.freelancers[0].displayName).toBe("Charlie Junior");
    expect(data.freelancers[2].displayName).toBe("Bob Designer");
  });

  it("supports sorting by completed jobs count", async () => {
    const res = await fetch(`${baseUrl}/api/users/freelancers?sortBy=jobs&sortOrder=desc`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as FreelancerDirectoryResponse;
    expect(data.freelancers[0].displayName).toBe("Bob Designer"); // 3 completed
    expect(data.freelancers[1].displayName).toBe("Alice Developer"); // 1 completed
    expect(data.freelancers[2].displayName).toBe("Charlie Junior"); // 0 completed
  });

  it("filters freelancers by search term (name, bio, or address)", async () => {
    const res = await fetch(`${baseUrl}/api/users/freelancers?search=soroban`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as FreelancerDirectoryResponse;
    expect(data.total).toBe(1);
    expect(data.freelancers[0].displayName).toBe("Alice Developer");
  });

  it("supports pagination with page and limit", async () => {
    const res = await fetch(`${baseUrl}/api/users/freelancers?page=1&limit=2`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as FreelancerDirectoryResponse;
    expect(data.freelancers).toHaveLength(2);
    expect(data.total).toBe(3);
    expect(data.totalPages).toBe(2);
    expect(data.page).toBe(1);
    const query = h.queryRaw.mock.calls[0][0] as { sql: string; values: unknown[] };
    expect(query.sql).toContain("LIMIT");
    expect(query.sql).toContain("OFFSET");
    expect(query.values.slice(-2)).toEqual([2, 0]);

    const resPage2 = await fetch(`${baseUrl}/api/users/freelancers?page=2&limit=2`);
    expect(resPage2.status).toBe(200);
    const dataPage2 = (await resPage2.json()) as FreelancerDirectoryResponse;
    expect(dataPage2.freelancers).toHaveLength(1);
    expect(dataPage2.freelancers[0].displayName).toBe("Charlie Junior");
  });

  it("supports GET /api/users as an alias", async () => {
    const res = await fetch(`${baseUrl}/api/users`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as FreelancerDirectoryResponse;
    expect(data.total).toBe(3);
  });

  it("does not conflict with GET /api/users/:address", async () => {
    const res = await fetch(`${baseUrl}/api/users/GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as { displayName: string };
    expect(data.displayName).toBe("Alice Developer");
  });

  it("serves a repeated directory query from cache and reports the hit (#290)", async () => {
    const first = await fetch(`${baseUrl}/api/users/freelancers`);
    expect(first.headers.get("x-cache")).toBe("MISS");
    expect(first.headers.get("cache-control")).toBe("public, max-age=60");
    const firstBody = await first.json();
    const countCalls = h.count.mock.calls.length;
    const queryCalls = h.queryRaw.mock.calls.length;

    const second = await fetch(`${baseUrl}/api/users/freelancers`);

    expect(second.headers.get("x-cache")).toBe("HIT");
    expect(await second.json()).toEqual(firstBody);
    // A hit must not touch the database at all.
    expect(h.count).toHaveBeenCalledTimes(countCalls);
    expect(h.queryRaw).toHaveBeenCalledTimes(queryCalls);
  });

  it("keys cached pages by every query input", async () => {
    const first = await fetch(`${baseUrl}/api/users/freelancers?page=1&limit=2`);
    expect(first.headers.get("x-cache")).toBe("MISS");

    // A different page is a different SQL query, so it must not reuse page 1.
    const second = await fetch(`${baseUrl}/api/users/freelancers?page=2&limit=2`);
    expect(second.headers.get("x-cache")).toBe("MISS");

    // Repeating the first page is now a hit even though page 2 was cached last.
    const third = await fetch(`${baseUrl}/api/users/freelancers?page=1&limit=2`);
    expect(third.headers.get("x-cache")).toBe("HIT");
  });

  it("re-reads the database after the cache is invalidated", async () => {
    await (await fetch(`${baseUrl}/api/users/freelancers`)).json();
    const queryCalls = h.queryRaw.mock.calls.length;

    invalidateFreelancerDirectory();

    const res = await fetch(`${baseUrl}/api/users/freelancers`);
    expect(res.headers.get("x-cache")).toBe("MISS");
    expect(h.queryRaw.mock.calls.length).toBeGreaterThan(queryCalls);
  });

  it("uses weighted confirmed scores matching computeWeightedAggregate and excludes unconfirmed/pending jobs (#525)", async () => {
    const { computeWeightedAggregate } = await import("../lib/reputation");

    fakeUsers = [
      {
        id: "user-weighted",
        stellarAddress: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
        displayName: "Weighted Pro",
        bio: "Soroban specialist",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        ratingsReceived: [
          { score: 5, job: { totalAmount: "100", status: "COMPLETED", escrowId: 1n } },
          { score: 1, job: { totalAmount: "900", status: "COMPLETED", escrowId: 2n } },
          // Pending/unconfirmed job ratings must not affect directory score:
          { score: 5, job: { totalAmount: "5000", status: "ACTIVE", escrowId: null } },
          // Zero-weight rating must not affect directory score:
          { score: 5, job: { totalAmount: "0", status: "COMPLETED", escrowId: 3n } },
        ],
        jobsAsFreelancer: [{ id: "job-1", status: "COMPLETED" }],
      },
    ];

    const confirmedOnly = fakeUsers[0].ratingsReceived.filter(
      (r) => r.job?.status === "COMPLETED" && r.job.escrowId !== null,
    ) as Array<{ score: number; job: { totalAmount: string } }>;
    const aggregate = computeWeightedAggregate(confirmedOnly);
    const expectedReputationAverage =
      aggregate.weight > 0n
        ? Number((Number(aggregate.totalScore) / Number(aggregate.weight)).toFixed(2))
        : 0;

    const res = await fetch(`${baseUrl}/api/users/freelancers`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as FreelancerDirectoryResponse;

    expect(data.freelancers[0].averageScore).toBe(1.4);
    expect(data.freelancers[0].averageScore).toBe(expectedReputationAverage);
    expect(data.freelancers[0].totalRatings).toBe(2);

    // Verify the SQL query itself joins Job, filters COMPLETED + escrowId IS NOT NULL, and weights by TRUNC(totalAmount * 10^7).
    const sqlCall = h.queryRaw.mock.calls[0][0] as { sql: string };
    expect(sqlCall.sql).toContain('INNER JOIN "Job" j ON j."id" = r."jobId"');
    expect(sqlCall.sql).toContain("j.\"status\"::text = 'COMPLETED'");
    expect(sqlCall.sql).toContain('j."escrowId" IS NOT NULL');
    expect(sqlCall.sql).toContain('TRUNC(j."totalAmount" * 10000000)');
  });
});
