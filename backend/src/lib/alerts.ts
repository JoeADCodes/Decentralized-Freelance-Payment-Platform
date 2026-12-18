/**
 * alerts.ts
 *
 * Operational alerting for indexer cursor lag and dead-letter growth (issue #306).
 *
 * Prevents silent desynchronization between on-chain contract state and the
 * off-chain platform database by checking:
 * 1. Ledger lag: difference between the Soroban RPC chain tip and the last indexed ledger.
 * 2. Dead-letter accumulation: number of unhandled failed contract events.
 *
 * Dispatches an alert webhook (Slack, Discord, PagerDuty, or custom webhook)
 * when configured thresholds are exceeded.
 */

import { SorobanRpc } from "@stellar/stellar-sdk";
import { config } from "../config";
import { prisma } from "../db";
import { setIndexerMetrics, indexerRetentionGapLedgers, sloAlertsTotal } from "./metrics";
import {
  evaluateSloBreaches,
  type SloBreach,
  type SloId,
  type SloSample,
  type SloTargets,
} from "./slo";

export interface IndexerAlertOptions {
  cursorLedger?: number;
  latestLedger?: number;
  deadLetterCount?: number;
  webhookUrl?: string;
  lagThreshold?: number;
  deadLetterThreshold?: number;
  cooldownMs?: number;
  now?: number;
  webhookTimeoutMs?: number;
  rpcTimeoutMs?: number;
  fetchFn?: typeof fetch;
  rpcServer?: Pick<SorobanRpc.Server, "getLatestLedger">;
}

export type IndexerAlertKey =
  | "INDEXER_LAG"
  | "DEAD_LETTER_GROWTH"
  | "INDEXER_COLLECTION_FAILURE";

export interface IndexerCollectionError {
  source: "cursor" | "rpc" | "dead_letter";
  message: string;
}

export interface IndexerAlertPayload {
  event: string;
  type:
    | "INDEXER_LAG"
    | "DEAD_LETTER_GROWTH"
    | "INDEXER_COLLECTION_FAILURE"
    | "INDEXER_MULTIPLE_ISSUES"
    | "INDEXER_ALERT_RESOLVED";
  severity: "critical" | "warning" | "info";
  message: string;
  text?: string;
  details: {
    cursorLedger: number | null;
    latestLedger: number | null;
    lag: number | null;
    lagThreshold: number;
    deadLetterCount: number | null;
    deadLetterThreshold: number;
    collectionErrors?: IndexerCollectionError[];
    resolvedAlerts?: IndexerAlertKey[];
  };
  timestamp: string;
}

export interface IndexerAlertStatus {
  cursorLedger: number | null;
  latestLedger: number | null;
  lag: number | null;
  deadLetterCount: number | null;
  lagAlertTriggered: boolean;
  deadLetterAlertTriggered: boolean;
  collectionErrorAlertTriggered: boolean;
  degraded: boolean;
  collectionErrors: IndexerCollectionError[];
  alertsSent: string[];
  suppressedAlerts: IndexerAlertKey[];
  resolvedAlerts: IndexerAlertKey[];
}

const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;
const DEFAULT_RPC_TIMEOUT_MS = 5_000;

interface ActiveIndexerAlertState {
  lastSentAt: number;
  severity: "warning" | "critical";
}

const activeIndexerAlerts = new Map<IndexerAlertKey, ActiveIndexerAlertState>();

/** Reset indexer alert cooldown/dedup state; intended for tests. */
export function resetIndexerAlertState(): void {
  activeIndexerAlerts.clear();
}

/**
 * Dispatch an alert webhook payload with a bounded AbortSignal timeout so a
 * slow or hung receiver cannot stall the indexer poll loop.
 */
export async function dispatchAlertWebhook(
  webhookUrl: string,
  payload: unknown,
  options: {
    fetchFn?: typeof fetch;
    timeoutMs?: number;
    logLabel?: string;
  } = {},
): Promise<boolean> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
  const label = options.logLabel ?? "Alert";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === "function") timer.unref();

  try {
    const res = await fetchFn(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.error(`[alerts] ${label} webhook responded with status ${res.status}`);
      return false;
    }
    return true;
  } catch (dispatchErr) {
    console.error(`[alerts] Failed to dispatch ${label.toLowerCase()} webhook:`, dispatchErr);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Check if the indexer is lagging behind the chain tip, if dead letters
 * exceed the threshold, or if metric collection itself failed (cursor DB,
 * Soroban RPC, dead-letter DB). Dispatches deduplicated, timeout-bounded
 * alert webhooks and recovery notifications.
 */
export async function checkIndexerLagAlert(
  options: IndexerAlertOptions = {},
): Promise<IndexerAlertStatus> {
  const webhookUrl = options.webhookUrl ?? config.ALERT_WEBHOOK_URL;
  const lagThreshold = options.lagThreshold ?? config.INDEXER_LAG_ALERT_THRESHOLD;
  const deadLetterThreshold = options.deadLetterThreshold ?? config.DEAD_LETTER_ALERT_THRESHOLD;
  const cooldownMs = options.cooldownMs ?? config.SLO_ALERT_COOLDOWN_MS;
  const now = options.now ?? Date.now();
  const webhookTimeoutMs = options.webhookTimeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;
  const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? fetch;

  const collectionErrors: IndexerCollectionError[] = [];

  // 1. Resolve cursor ledger (do not substitute 0 on DB error)
  let cursorLedger: number | null = options.cursorLedger ?? null;
  if (options.cursorLedger === undefined) {
    try {
      if (typeof prisma?.indexerCursor?.findUnique === "function") {
        const row = await prisma.indexerCursor.findUnique({ where: { id: "main" } });
        cursorLedger = row?.lastLedger ?? 0;
      } else {
        cursorLedger = 0;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (process.env.NODE_ENV !== "test") {
        console.error("[alerts] Failed to query indexer cursor:", err);
      }
      collectionErrors.push({ source: "cursor", message: msg });
      cursorLedger = null;
    }
  }

  // 2. Resolve latest ledger from RPC (do not substitute cursorLedger on RPC error)
  let latestLedger: number | null = options.latestLedger ?? null;
  if (options.latestLedger === undefined) {
    try {
      const rpc =
        options.rpcServer ??
        new SorobanRpc.Server(config.SOROBAN_RPC_URL, {
          allowHttp: config.SOROBAN_RPC_URL.startsWith("http://"),
        });
      const tip = await withTimeout(
        rpc.getLatestLedger(),
        rpcTimeoutMs,
        `Soroban RPC getLatestLedger timed out after ${rpcTimeoutMs}ms`,
      );
      latestLedger = tip.sequence;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (process.env.NODE_ENV !== "test") {
        console.error("[alerts] Failed to fetch latest ledger from Soroban RPC:", err);
      }
      collectionErrors.push({ source: "rpc", message: msg });
      latestLedger = null;
    }
  }

  // 3. Resolve dead letter count (do not substitute 0 on DB error)
  let deadLetterCount: number | null = options.deadLetterCount ?? null;
  if (options.deadLetterCount === undefined) {
    try {
      if (typeof prisma?.indexerDeadLetter?.count === "function") {
        deadLetterCount = await prisma.indexerDeadLetter.count();
      } else {
        deadLetterCount = 0;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (process.env.NODE_ENV !== "test") {
        console.error("[alerts] Failed to count dead letters:", err);
      }
      collectionErrors.push({ source: "dead_letter", message: msg });
      deadLetterCount = null;
    }
  }

  const lag =
    cursorLedger !== null && latestLedger !== null
      ? Math.max(0, latestLedger - cursorLedger)
      : null;
  const lagAlertTriggered = lag !== null && lag > lagThreshold;
  const deadLetterAlertTriggered =
    deadLetterCount !== null && deadLetterCount >= deadLetterThreshold;
  const collectionErrorAlertTriggered = collectionErrors.length > 0;
  const degraded = collectionErrorAlertTriggered;
  const alertsSent: string[] = [];
  const suppressedAlerts: IndexerAlertKey[] = [];
  const resolvedAlerts: IndexerAlertKey[] = [];

  // Update Prometheus metrics only for metrics that were actually collected
  setIndexerMetrics({
    cursorLedger: cursorLedger ?? undefined,
    latestLedger: latestLedger ?? undefined,
    lag: lag ?? undefined,
    deadLetterCount: deadLetterCount ?? undefined,
  });

  // Resolve previously active alerts only when the underlying metric is known and healthy
  if (activeIndexerAlerts.has("INDEXER_LAG") && lag !== null && !lagAlertTriggered) {
    activeIndexerAlerts.delete("INDEXER_LAG");
    resolvedAlerts.push("INDEXER_LAG");
  }
  if (
    activeIndexerAlerts.has("DEAD_LETTER_GROWTH") &&
    deadLetterCount !== null &&
    !deadLetterAlertTriggered
  ) {
    activeIndexerAlerts.delete("DEAD_LETTER_GROWTH");
    resolvedAlerts.push("DEAD_LETTER_GROWTH");
  }
  if (activeIndexerAlerts.has("INDEXER_COLLECTION_FAILURE") && !collectionErrorAlertTriggered) {
    activeIndexerAlerts.delete("INDEXER_COLLECTION_FAILURE");
    resolvedAlerts.push("INDEXER_COLLECTION_FAILURE");
  }

  if (resolvedAlerts.length > 0) {
    const resolvedMsg = `[RESOLVED] Indexer alert(s) cleared: ${resolvedAlerts.join(", ")}`;
    console.info(`[alerts] ${resolvedMsg}`);
    if (webhookUrl) {
      const resolvedPayload: IndexerAlertPayload = {
        event: "indexer_alert_resolved",
        type: "INDEXER_ALERT_RESOLVED",
        severity: "info",
        message: resolvedMsg,
        text: resolvedMsg,
        details: {
          cursorLedger,
          latestLedger,
          lag,
          lagThreshold,
          deadLetterCount,
          deadLetterThreshold,
          resolvedAlerts,
        },
        timestamp: new Date(now).toISOString(),
      };
      const sent = await dispatchAlertWebhook(webhookUrl, resolvedPayload, {
        fetchFn,
        timeoutMs: webhookTimeoutMs,
        logLabel: "Indexer resolution",
      });
      if (sent) alertsSent.push(webhookUrl);
    }
  }

  const triggeredKeys: Array<{ key: IndexerAlertKey; severity: "warning" | "critical"; issue: string }> = [];
  if (lagAlertTriggered && lag !== null) {
    triggeredKeys.push({
      key: "INDEXER_LAG",
      severity: lag > lagThreshold * 2 ? "critical" : "warning",
      issue: `Indexer cursor lag is ${lag} ledgers (threshold: ${lagThreshold}, cursor: ${cursorLedger}, tip: ${latestLedger})`,
    });
  }
  if (deadLetterAlertTriggered && deadLetterCount !== null) {
    triggeredKeys.push({
      key: "DEAD_LETTER_GROWTH",
      severity: deadLetterCount >= deadLetterThreshold * 2 ? "critical" : "warning",
      issue: `Indexer dead-letter count is ${deadLetterCount} (threshold: ${deadLetterThreshold})`,
    });
  }
  if (collectionErrorAlertTriggered) {
    triggeredKeys.push({
      key: "INDEXER_COLLECTION_FAILURE",
      severity: "critical",
      issue: `Indexer metric collection failed (${collectionErrors.map((e) => `${e.source}: ${e.message}`).join("; ")})`,
    });
  }

  const due = triggeredKeys.filter((item) => {
    const prev = activeIndexerAlerts.get(item.key);
    if (!prev) return true;
    const escalated = prev.severity === "warning" && item.severity === "critical";
    if (!escalated && now - prev.lastSentAt < cooldownMs) {
      suppressedAlerts.push(item.key);
      return false;
    }
    return true;
  });

  if (due.length > 0) {
    const message = `[ALERT] ${due.map((d) => d.issue).join("; ")}`;
    console.warn(`[alerts] ${message}`);

    const alertType: IndexerAlertPayload["type"] =
      due.length > 1 ? "INDEXER_MULTIPLE_ISSUES" : due[0].key;
    const severity: "warning" | "critical" = due.some((d) => d.severity === "critical")
      ? "critical"
      : "warning";

    const payload: IndexerAlertPayload = {
      event: "indexer_alert",
      type: alertType,
      severity,
      message,
      text: message,
      details: {
        cursorLedger,
        latestLedger,
        lag,
        lagThreshold,
        deadLetterCount,
        deadLetterThreshold,
        ...(collectionErrors.length > 0 ? { collectionErrors } : {}),
      },
      timestamp: new Date(now).toISOString(),
    };

    if (webhookUrl) {
      const sent = await dispatchAlertWebhook(webhookUrl, payload, {
        fetchFn,
        timeoutMs: webhookTimeoutMs,
        logLabel: "Alert",
      });
      if (sent) {
        alertsSent.push(webhookUrl);
        for (const item of due) {
          activeIndexerAlerts.set(item.key, { lastSentAt: now, severity: item.severity });
        }
      }
    } else {
      console.warn("[alerts] Alert triggered but no ALERT_WEBHOOK_URL is configured.");
    }
  }

  return {
    cursorLedger,
    latestLedger,
    lag,
    deadLetterCount,
    lagAlertTriggered,
    deadLetterAlertTriggered,
    collectionErrorAlertTriggered,
    degraded,
    collectionErrors,
    alertsSent,
    suppressedAlerts,
    resolvedAlerts,
  };
}

export interface RetentionGapInfo {
  cursorLedger: number;
  earliestAvailableLedger: number;
  latestLedger: number;
  gapLedgers: number;
}

export interface RetentionGapAlertPayload {
  event: "indexer_retention_gap";
  type: "INDEXER_RETENTION_GAP";
  severity: "critical";
  message: string;
  text: string;
  details: RetentionGapInfo;
  timestamp: string;
}

export interface RetentionGapAlertResult {
  alerted: boolean;
  webhookSent: boolean;
  payload: RetentionGapAlertPayload;
}

/**
 * Alert when the RPC retention window has moved past the indexer cursor, so
 * missed ledgers can no longer be replayed from events (#504).
 */
export async function checkRetentionWindowAlert(
  gap: RetentionGapInfo,
  options: { webhookUrl?: string; fetchFn?: typeof fetch } = {},
): Promise<RetentionGapAlertResult> {
  const webhookUrl = options.webhookUrl ?? config.ALERT_WEBHOOK_URL;
  const fetchFn = options.fetchFn ?? fetch;
  const message =
    `[ALERT] Indexer cursor at ledger ${gap.cursorLedger} is ${gap.gapLedgers} ledgers ` +
    `behind the RPC retention window (earliest available: ${gap.earliestAvailableLedger}, tip: ${gap.latestLedger}). ` +
    "Events in the gap can no longer be replayed from RPC; reconcile state from chain views.";

  const payload: RetentionGapAlertPayload = {
    event: "indexer_retention_gap",
    type: "INDEXER_RETENTION_GAP",
    severity: "critical",
    message,
    text: message,
    details: gap,
    timestamp: new Date().toISOString(),
  };

  console.error(`[alerts] ${message}`);
  try {
    indexerRetentionGapLedgers.set(gap.gapLedgers);
  } catch {
    // metric update must never block alerting
  }

  let webhookSent = false;
  if (webhookUrl) {
    webhookSent = await dispatchAlertWebhook(webhookUrl, payload, {
      fetchFn,
      logLabel: "Retention alert",
    });
  } else {
    console.warn("[alerts] Retention gap alert triggered but no ALERT_WEBHOOK_URL is configured.");
  }

  return { alerted: true, webhookSent, payload };
}

// ---------------------------------------------------------------------------
// SLO breach alerting with cooldown/dedup (issue #560)
// ---------------------------------------------------------------------------

export interface SloAlertOptions {
  sample?: SloSample;
  targets?: Partial<SloTargets>;
  webhookUrl?: string;
  cooldownMs?: number;
  now?: number;
  fetchFn?: typeof fetch;
  log?: (message: string) => void;
}

export interface SloAlertPayload {
  event: "slo_alert";
  type: "SLO_BREACH";
  severity: "warning" | "critical";
  message: string;
  text: string;
  details: {
    breaches: Array<{
      id: string;
      metric: string;
      observed: number;
      threshold: number;
      unit: string;
      message: string;
    }>;
  };
  timestamp: string;
}

export interface SloAlertStatus {
  breaches: SloBreach[];
  sent: SloBreach[];
  suppressed: SloBreach[];
  resolved: string[];
  alertsSent: string[];
}

const lastSentAt = new Map<SloId, number>();
const activeSloBreaches = new Set<SloId>();

/** Reset cooldown/dedup state; intended for tests. */
export function resetSloAlertState(): void {
  lastSentAt.clear();
  activeSloBreaches.clear();
}

/**
 * Evaluate SLO breaches from a sample (or the caller-supplied live sample),
 * dispatch one webhook containing every due breach, and suppress repeats
 * inside the cooldown window. Resolved breaches clear their dedup state so a
 * new incident alerts immediately.
 */
export async function checkSloAlerts(options: SloAlertOptions = {}): Promise<SloAlertStatus> {
  const now = options.now ?? Date.now();
  const cooldownMs = options.cooldownMs ?? config.SLO_ALERT_COOLDOWN_MS;
  const webhookUrl = options.webhookUrl ?? config.ALERT_WEBHOOK_URL;
  const fetchFn = options.fetchFn ?? fetch;
  const log = options.log ?? console.warn;

  const targets: SloTargets = {
    apiLatencyP95Ms: config.API_LATENCY_SLO_MS,
    apiErrorRate: config.API_ERROR_RATE_SLO,
    indexerLagLedgers: config.INDEXER_LAG_ALERT_THRESHOLD,
    webhookFailureRate: config.WEBHOOK_FAILURE_SLO,
    lcpP75Ms: config.WEB_VITALS_LCP_SLO_MS,
    inpP75Ms: config.WEB_VITALS_INP_SLO_MS,
    clsP75: config.WEB_VITALS_CLS_SLO,
    ttfbP75Ms: config.WEB_VITALS_TTFB_SLO_MS,
    ...options.targets,
  };

  const sample = options.sample ?? {};
  const breaches = evaluateSloBreaches(sample, targets);

  const breachedIds = new Set(breaches.map((breach) => breach.id));
  const resolved: string[] = [];
  for (const id of [...activeSloBreaches]) {
    if (!breachedIds.has(id)) {
      activeSloBreaches.delete(id);
      lastSentAt.delete(id);
      resolved.push(id);
      sloAlertsTotal.inc({ slo: id, outcome: "resolved" });
    }
  }

  const sent: SloBreach[] = [];
  const suppressed: SloBreach[] = [];
  for (const breach of breaches) {
    const last = lastSentAt.get(breach.id);
    if (last !== undefined && now - last < cooldownMs) {
      suppressed.push(breach);
      sloAlertsTotal.inc({ slo: breach.id, outcome: "suppressed" });
    } else {
      sent.push(breach);
    }
  }

  const alertsSent: string[] = [];
  if (sent.length > 0) {
    for (const breach of sent) activeSloBreaches.add(breach.id);

    const critical = sent.some((breach) => breach.observed > breach.threshold * 2);
    const message = `[ALERT] SLO breach: ${sent.map((breach) => breach.message).join("; ")}`;
    log(`[alerts] ${message}`);

    const payload: SloAlertPayload = {
      event: "slo_alert",
      type: "SLO_BREACH",
      severity: critical ? "critical" : "warning",
      message,
      text: message,
      details: {
        breaches: sent.map((breach) => ({
          id: breach.id,
          metric: breach.metric,
          observed: breach.observed,
          threshold: breach.threshold,
          unit: breach.unit,
          message: breach.message,
        })),
      },
      timestamp: new Date(now).toISOString(),
    };

    if (webhookUrl) {
      const ok = await dispatchAlertWebhook(webhookUrl, payload, {
        fetchFn,
        logLabel: "SLO alert",
      });
      if (ok) {
        alertsSent.push(webhookUrl);
        for (const breach of sent) {
          lastSentAt.set(breach.id, now);
          sloAlertsTotal.inc({ slo: breach.id, outcome: "sent" });
        }
      }
    } else {
      console.warn("[alerts] SLO breach detected but no ALERT_WEBHOOK_URL is configured.");
    }
  }

  return { breaches, sent, suppressed, resolved, alertsSent };
}

// ---------------------------------------------------------------------------
// Contract freshness / configuration drift alerting (issue #541)
// ---------------------------------------------------------------------------

export interface ContractFreshnessAlertInput {
  configured: boolean;
  healthy: boolean;
  idFreshness: { status: string; mismatches?: unknown[]; missing?: unknown[] };
  configSync: { status: string; reason?: string; cause?: string; mismatches?: unknown[] };
}

let lastContractDriftSentAt: number | null = null;
let contractDriftActive = false;

/** Reset contract freshness alert state; intended for tests. */
export function resetContractFreshnessAlertState(): void {
  lastContractDriftSentAt = null;
  contractDriftActive = false;
}

/**
 * Trigger a deduplicated alert when contract IDs are stale, on-chain contract
 * configuration has drifted, or contract verification RPC fails.
 */
export async function checkContractFreshnessAlert(
  report: ContractFreshnessAlertInput,
  options: {
    webhookUrl?: string;
    cooldownMs?: number;
    now?: number;
    fetchFn?: typeof fetch;
    webhookTimeoutMs?: number;
  } = {},
): Promise<{ alerted: boolean; suppressed: boolean; resolved: boolean }> {
  const webhookUrl = options.webhookUrl ?? config.ALERT_WEBHOOK_URL;
  const cooldownMs = options.cooldownMs ?? config.SLO_ALERT_COOLDOWN_MS;
  const now = options.now ?? Date.now();
  const fetchFn = options.fetchFn ?? fetch;

  if (!report.configured) {
    return { alerted: false, suppressed: false, resolved: false };
  }

  if (report.healthy) {
    if (!contractDriftActive) {
      return { alerted: false, suppressed: false, resolved: false };
    }
    contractDriftActive = false;
    lastContractDriftSentAt = null;
    const message = "[RESOLVED] Contract freshness and on-chain configuration are healthy again.";
    console.info(`[alerts] ${message}`);
    if (webhookUrl) {
      await dispatchAlertWebhook(
        webhookUrl,
        {
          event: "contract_freshness_resolved",
          type: "CONTRACT_FRESHNESS_RESOLVED",
          severity: "info",
          message,
          text: message,
          timestamp: new Date(now).toISOString(),
        },
        { fetchFn, timeoutMs: options.webhookTimeoutMs, logLabel: "Contract freshness resolution" },
      );
    }
    return { alerted: false, suppressed: false, resolved: true };
  }

  if (lastContractDriftSentAt !== null && now - lastContractDriftSentAt < cooldownMs) {
    return { alerted: false, suppressed: true, resolved: false };
  }

  const reasons: string[] = [];
  if (report.idFreshness.status === "stale") {
    reasons.push("configured contract IDs do not match deployment manifest");
  }
  if (report.configSync.status === "drifted") {
    reasons.push("on-chain contract configuration drifted from expected settings");
  } else if (report.configSync.status === "unverifiable") {
    reasons.push(
      `contract verification failed (${report.configSync.cause ?? "error"}: ${report.configSync.reason ?? "unknown"})`,
    );
  }

  const message = `[ALERT] Contract freshness check failed: ${reasons.join("; ")}`;
  console.warn(`[alerts] ${message}`);

  contractDriftActive = true;
  if (webhookUrl) {
    const sent = await dispatchAlertWebhook(
      webhookUrl,
      {
        event: "contract_freshness_alert",
        type: "CONTRACT_FRESHNESS_DRIFT",
        severity: "critical",
        message,
        text: message,
        details: {
          idFreshness: report.idFreshness,
          configSync: report.configSync,
        },
        timestamp: new Date(now).toISOString(),
      },
      { fetchFn, timeoutMs: options.webhookTimeoutMs, logLabel: "Contract freshness alert" },
    );
    if (sent) {
      lastContractDriftSentAt = now;
      return { alerted: true, suppressed: false, resolved: false };
    }
  }
  return { alerted: false, suppressed: false, resolved: false };
}
