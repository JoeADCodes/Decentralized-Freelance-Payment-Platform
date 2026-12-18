import { Router, type RequestHandler } from "express";
import { prisma } from "../db";
import { config } from "../config";
import { isListed, parseList } from "../lib/access";
import { requireAuth } from "../middleware/auth";
import { AppError } from "../middleware/errorHandler";
import { dispatchEvent, restoreDeadLetterEvent } from "../indexer";
import { SLO_DEFINITIONS, getSloSample } from "../lib/slo";

export const adminIndexerRouter = Router();

const requireIndexerAdmin: RequestHandler = (_req, res, next) => {
  const admins = parseList(config.INDEXER_ADMIN_ADDRESSES);
  if (admins.length === 0) {
    return next(new AppError(503, "Indexer administration is unavailable: no admins configured"));
  }
  if (!isListed(res.locals.stellarAddress, admins)) {
    return next(new AppError(403, "Only a configured admin can access indexer administration"));
  }
  next();
};

// GET /api/admin/indexer/dead-letters (issue #246)
adminIndexerRouter.get("/dead-letters", requireAuth, requireIndexerAdmin, async (req, res, next) => {
  try {
    let limit = 50;
    if (req.query.limit !== undefined) {
      const parsedLimit = parseInt(String(req.query.limit), 10);
      if (isNaN(parsedLimit) || parsedLimit < 1) {
        throw new AppError(400, "Invalid limit parameter");
      }
      limit = Math.min(parsedLimit, 100);
    }

    let offset = 0;
    if (req.query.offset !== undefined) {
      const parsedOffset = parseInt(String(req.query.offset), 10);
      if (isNaN(parsedOffset) || parsedOffset < 0) {
        throw new AppError(400, "Invalid offset parameter");
      }
      offset = parsedOffset;
    }

    const [deadLetters, total] = await Promise.all([
      prisma.indexerDeadLetter.findMany({
        select: {
          id: true,
          ledger: true,
          eventName: true,
          contractId: true,
          error: true,
          attempts: true,
          firstSeenAt: true,
          lastSeenAt: true,
        },
        orderBy: { lastSeenAt: "desc" },
        skip: offset,
        take: limit,
      }),
      prisma.indexerDeadLetter.count(),
    ]);

    res.json({ deadLetters, total, limit, offset });
  } catch (err) {
    next(err);
  }
});

async function replay(id: string): Promise<void> {
  const row = await prisma.indexerDeadLetter.findUnique({ where: { id } });
  if (!row) throw new AppError(404, "Dead-letter event not found");

  let event;
  try {
    event = restoreDeadLetterEvent(row.eventPayload);
  } catch {
    throw new AppError(409, "Dead-letter event has no valid replay payload");
  }

  await dispatchEvent(event);
  await prisma.indexerDeadLetter.delete({ where: { id } });
}

adminIndexerRouter.post("/replay/:id", requireAuth, requireIndexerAdmin, async (req, res, next) => {
  try {
    await replay(req.params.id);
    res.json({ replayed: 1, id: req.params.id });
  } catch (err) {
    next(err);
  }
});

adminIndexerRouter.post("/replay-all", requireAuth, requireIndexerAdmin, async (_req, res, next) => {
  try {
    const rows = await prisma.indexerDeadLetter.findMany({ orderBy: { lastSeenAt: "asc" } });
    const replayed: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];

    for (const row of rows) {
      try {
        await replay(row.id);
        replayed.push(row.id);
      } catch (err) {
        failed.push({
          id: row.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    res.json({ replayed: replayed.length, failed });
  } catch (err) {
    next(err);
  }
});

interface CacheStatRow {
  target?: unknown;
  hit_percentage?: unknown;
}

interface UnusedIndexRow {
  table_name?: unknown;
  index_name?: unknown;
  scan_count?: unknown;
  index_size?: unknown;
}

interface IndexStatRow {
  table_name?: unknown;
  index_name?: unknown;
  scan_count?: unknown;
  index_size?: unknown;
  table_size?: unknown;
}

function parseHitRatio(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > 100) return null;
  return num;
}

function safeErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Queries PostgreSQL catalog tables for index health, bloat, and cache hit ratios (issue #378, hardened by #539).
 *
 * Each metric query runs independently so partial failures report `null` and an
 * explicit per-metric error rather than fabricated ratios or empty arrays, and
 * legitimate 0% cache hit ratios are preserved.
 */
export async function getDatabaseHealth(dbClient: typeof prisma = prisma) {
  const rawDb = dbClient as unknown as {
    $queryRawUnsafe: (query: string) => Promise<unknown>;
  };

  const [cacheResult, unusedResult, indexResult] = await Promise.allSettled([
    rawDb.$queryRawUnsafe(`
      SELECT 'table' AS target,
             ROUND(100.0 * SUM(heap_blks_hit) / NULLIF(SUM(heap_blks_hit + heap_blks_read), 0), 2) AS hit_percentage
      FROM pg_statio_user_tables
      UNION ALL
      SELECT 'index' AS target,
             ROUND(100.0 * SUM(idx_blks_hit) / NULLIF(SUM(idx_blks_hit + idx_blks_read), 0), 2) AS hit_percentage
      FROM pg_statio_user_tables;
    `),
    rawDb.$queryRawUnsafe(`
      SELECT ui.relname AS table_name,
             ui.indexrelname AS index_name,
             ui.idx_scan AS scan_count,
             pg_size_pretty(pg_relation_size(ui.indexrelid)) AS index_size
      FROM pg_stat_user_indexes ui
      JOIN pg_index i ON ui.indexrelid = i.indexrelid
      WHERE ui.idx_scan = 0
        AND NOT i.indisunique
        AND NOT i.indisprimary
      ORDER BY pg_relation_size(ui.indexrelid) DESC
      LIMIT 20;
    `),
    rawDb.$queryRawUnsafe(`
      SELECT ui.relname AS table_name,
             ui.indexrelname AS index_name,
             ui.idx_scan AS scan_count,
             pg_size_pretty(pg_relation_size(ui.indexrelid)) AS index_size,
             pg_size_pretty(pg_relation_size(ui.relid)) AS table_size
      FROM pg_stat_user_indexes ui
      ORDER BY pg_relation_size(ui.indexrelid) DESC
      LIMIT 30;
    `),
  ]);

  const errors: Record<string, string> = {};

  let cacheHitRatio: { table: number | null; index: number | null };
  if (cacheResult.status === "fulfilled") {
    const rows = Array.isArray(cacheResult.value) ? (cacheResult.value as CacheStatRow[]) : [];
    const tableRow = rows.find((s) => s.target === "table");
    const indexRow = rows.find((s) => s.target === "index");
    cacheHitRatio = {
      table: parseHitRatio(tableRow?.hit_percentage),
      index: parseHitRatio(indexRow?.hit_percentage),
    };
  } else {
    cacheHitRatio = { table: null, index: null };
    errors.cacheHitRatio = safeErrorMessage(cacheResult.reason);
  }

  let unusedIndexes: Array<{
    tableName: string;
    indexName: string;
    scanCount: number;
    indexSize: string;
  }> | null;
  if (unusedResult.status === "fulfilled") {
    const rows = Array.isArray(unusedResult.value) ? (unusedResult.value as UnusedIndexRow[]) : [];
    unusedIndexes = rows.map((idx) => ({
      tableName: String(idx.table_name ?? ""),
      indexName: String(idx.index_name ?? ""),
      scanCount: Number(idx.scan_count ?? 0),
      indexSize: String(idx.index_size ?? ""),
    }));
  } else {
    unusedIndexes = null;
    errors.unusedIndexes = safeErrorMessage(unusedResult.reason);
  }

  let indexes: Array<{
    tableName: string;
    indexName: string;
    scanCount: number;
    indexSize: string;
    tableSize: string;
  }> | null;
  if (indexResult.status === "fulfilled") {
    const rows = Array.isArray(indexResult.value) ? (indexResult.value as IndexStatRow[]) : [];
    indexes = rows.map((idx) => ({
      tableName: String(idx.table_name ?? ""),
      indexName: String(idx.index_name ?? ""),
      scanCount: Number(idx.scan_count ?? 0),
      indexSize: String(idx.index_size ?? ""),
      tableSize: String(idx.table_size ?? ""),
    }));
  } else {
    indexes = null;
    errors.indexes = safeErrorMessage(indexResult.reason);
  }

  const failedCount = Object.keys(errors).length;
  const status =
    failedCount === 0 ? "healthy" : failedCount === 3 ? "unavailable" : "degraded";

  return {
    status,
    timestamp: new Date().toISOString(),
    cacheHitRatio,
    unusedIndexes,
    indexes,
    ...(failedCount > 0
      ? {
          errors,
          warning: Object.entries(errors)
            .map(([metric, msg]) => `${metric}: ${msg}`)
            .join("; "),
        }
      : {}),
  };
}

// GET /api/admin/indexer/slo (issue #560)
adminIndexerRouter.get("/slo", requireAuth, requireIndexerAdmin, (_req, res) => {
  res.json({
    targets: SLO_DEFINITIONS,
    sample: getSloSample(),
    alertThresholds: {
      apiLatencyP95Ms: config.API_LATENCY_SLO_MS,
      apiErrorRate: config.API_ERROR_RATE_SLO,
      indexerLagLedgers: config.INDEXER_LAG_ALERT_THRESHOLD,
      webhookFailureRate: config.WEBHOOK_FAILURE_SLO,
      lcpP75Ms: config.WEB_VITALS_LCP_SLO_MS,
      inpP75Ms: config.WEB_VITALS_INP_SLO_MS,
      clsP75: config.WEB_VITALS_CLS_SLO,
      ttfbP75Ms: config.WEB_VITALS_TTFB_SLO_MS,
    },
  });
});

// GET /api/admin/db-health & GET /api/admin/indexer/db-health (issue #378)
adminIndexerRouter.get("/db-health", requireAuth, requireIndexerAdmin, async (_req, res, next) => {
  try {
    const health = await getDatabaseHealth();
    res.json(health);
  } catch (err) {
    next(err);
  }
});

// POST /api/admin/indexer/reconcile & POST /api/admin/indexer/reconcile/run (issue #503)
const triggerReconciliation: RequestHandler = async (req, res, next) => {
  try {
    const { runReconciliation } = await import("../lib/reconciliation");
    const dryRun = req.body?.dryRun === true || req.query.dryRun === "true";
    const result = await runReconciliation({
      dryRun,
      trigger: "admin",
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
};
adminIndexerRouter.post("/reconcile", requireAuth, requireIndexerAdmin, triggerReconciliation);
adminIndexerRouter.post("/reconcile/run", requireAuth, requireIndexerAdmin, triggerReconciliation);
adminIndexerRouter.post(
  "/reconciliation/run",
  requireAuth,
  requireIndexerAdmin,
  triggerReconciliation,
);

const reconciliationStatus: RequestHandler = async (_req, res, next) => {
  try {
    const { getReconciliationStatus } = await import("../lib/reconciliation");
    const status = await getReconciliationStatus();
    res.json(status);
  } catch (err) {
    next(err);
  }
};
adminIndexerRouter.get(
  "/reconcile/status",
  requireAuth,
  requireIndexerAdmin,
  reconciliationStatus,
);
adminIndexerRouter.get(
  "/reconciliation/status",
  requireAuth,
  requireIndexerAdmin,
  reconciliationStatus,
);
adminIndexerRouter.get(
  "/reconciliation",
  requireAuth,
  requireIndexerAdmin,
  reconciliationStatus,
);

// GET /api/admin/indexer/contract-freshness (issue #541)
adminIndexerRouter.get(
  "/contract-freshness",
  requireAuth,
  requireIndexerAdmin,
  async (_req, res, next) => {
    try {
      const { evaluateContractFreshness } = await import("../lib/contractFreshness");
      const report = await evaluateContractFreshness(
        {
          ESCROW_CONTRACT_ID: config.ESCROW_CONTRACT_ID,
          DISPUTE_CONTRACT_ID: config.DISPUTE_CONTRACT_ID,
          REPUTATION_CONTRACT_ID: config.REPUTATION_CONTRACT_ID,
          USDC_CONTRACT_ID: config.USDC_CONTRACT_ID,
          XLM_CONTRACT_ID: config.XLM_CONTRACT_ID,
          ARBITRATOR_ADDRESSES: config.ARBITRATOR_ADDRESSES,
          DEFAULT_ASSET: config.DEFAULT_ASSET,
        },
        { force: true },
      );
      res.json({
        ...report,
        overrideActive: config.ALLOW_STALE_CONTRACTS,
      });
    } catch (err) {
      next(err);
    }
  },
);
