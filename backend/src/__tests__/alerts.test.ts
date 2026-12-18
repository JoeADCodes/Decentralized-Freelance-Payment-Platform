import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  checkIndexerLagAlert,
  resetIndexerAlertState,
  type IndexerAlertPayload,
} from "../lib/alerts";
import { prisma } from "../db";

describe("Indexer Alerting System (Issue #306, #540)", () => {
  let dispatchedPayloads: { url: string; payload: IndexerAlertPayload; signal?: AbortSignal | null }[];
  let mockFetch: typeof fetch;

  beforeEach(() => {
    resetIndexerAlertState();
    vi.restoreAllMocks();
    dispatchedPayloads = [];
    mockFetch = vi.fn(async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (init?.body) {
        dispatchedPayloads.push({
          url: String(url),
          payload: JSON.parse(String(init.body)) as IndexerAlertPayload,
          signal: init.signal,
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        statusText: "OK",
      });
    });
  });

  it("does not trigger alerts when lag and dead letters are within normal limits", async () => {
    const status = await checkIndexerLagAlert({
      cursorLedger: 10_000,
      latestLedger: 10_050, // 50 ledgers lag (< 1000 threshold)
      deadLetterCount: 2, // 2 dead letters (< 10 threshold)
      webhookUrl: "https://alerts.example.com/webhook",
      fetchFn: mockFetch,
    });

    expect(status.lag).toBe(50);
    expect(status.lagAlertTriggered).toBe(false);
    expect(status.deadLetterAlertTriggered).toBe(false);
    expect(status.alertsSent).toHaveLength(0);
    expect(dispatchedPayloads).toHaveLength(0);
  });

  it("triggers an alert when indexer cursor falls behind by more than the threshold", async () => {
    const status = await checkIndexerLagAlert({
      cursorLedger: 10_000,
      latestLedger: 11_500, // 1500 ledgers lag (> 1000 threshold)
      deadLetterCount: 0,
      webhookUrl: "https://alerts.example.com/webhook",
      lagThreshold: 1000,
      fetchFn: mockFetch,
    });

    expect(status.lag).toBe(1500);
    expect(status.lagAlertTriggered).toBe(true);
    expect(status.deadLetterAlertTriggered).toBe(false);
    expect(status.alertsSent).toContain("https://alerts.example.com/webhook");

    expect(dispatchedPayloads).toHaveLength(1);
    const alert = dispatchedPayloads[0];
    expect(alert.url).toBe("https://alerts.example.com/webhook");
    expect(alert.payload.event).toBe("indexer_alert");
    expect(alert.payload.type).toBe("INDEXER_LAG");
    expect(alert.payload.details.lag).toBe(1500);
    expect(alert.payload.details.cursorLedger).toBe(10_000);
    expect(alert.payload.details.latestLedger).toBe(11_500);
    expect(alert.payload.message).toContain("Indexer cursor lag is 1500 ledgers");
  });

  it("triggers an alert when dead-letter count reaches or exceeds threshold", async () => {
    const status = await checkIndexerLagAlert({
      cursorLedger: 10_000,
      latestLedger: 10_010,
      deadLetterCount: 15, // >= 10 threshold
      webhookUrl: "https://alerts.example.com/webhook",
      deadLetterThreshold: 10,
      fetchFn: mockFetch,
    });

    expect(status.deadLetterAlertTriggered).toBe(true);
    expect(status.lagAlertTriggered).toBe(false);
    expect(dispatchedPayloads).toHaveLength(1);
    expect(dispatchedPayloads[0].payload.type).toBe("DEAD_LETTER_GROWTH");
    expect(dispatchedPayloads[0].payload.details.deadLetterCount).toBe(15);
  });

  it("triggers multiple issues alert with critical severity when both thresholds are exceeded", async () => {
    const status = await checkIndexerLagAlert({
      cursorLedger: 10_000,
      latestLedger: 13_000, // 3000 ledgers lag (> 2x threshold)
      deadLetterCount: 25, // 25 dead letters (> 2x threshold)
      webhookUrl: "https://alerts.example.com/webhook",
      lagThreshold: 1000,
      deadLetterThreshold: 10,
      fetchFn: mockFetch,
    });

    expect(status.lagAlertTriggered).toBe(true);
    expect(status.deadLetterAlertTriggered).toBe(true);
    expect(dispatchedPayloads).toHaveLength(1);
    expect(dispatchedPayloads[0].payload.type).toBe("INDEXER_MULTIPLE_ISSUES");
    expect(dispatchedPayloads[0].payload.severity).toBe("critical");
  });

  it("gracefully handles alert condition when no webhookUrl is configured", async () => {
    const consoleSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const status = await checkIndexerLagAlert({
      cursorLedger: 10_000,
      latestLedger: 12_000,
      deadLetterCount: 0,
      webhookUrl: "", // No webhook configured
      fetchFn: mockFetch,
    });

    expect(status.lagAlertTriggered).toBe(true);
    expect(status.alertsSent).toHaveLength(0);
    expect(dispatchedPayloads).toHaveLength(0);
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining("Alert triggered but no ALERT_WEBHOOK_URL is configured"),
    );

    consoleSpy.mockRestore();
  });

  it("handles webhook network errors gracefully without throwing", async () => {
    const failingFetch = vi.fn().mockRejectedValue(new Error("Network connection failed"));
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      checkIndexerLagAlert({
        cursorLedger: 10_000,
        latestLedger: 12_000,
        deadLetterCount: 0,
        webhookUrl: "https://alerts.example.com/webhook",
        fetchFn: failingFetch,
      }),
    ).resolves.toBeDefined();

    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining("Failed to dispatch alert webhook:"),
      expect.any(Error),
    );

    consoleErrorSpy.mockRestore();
  });

  it("records cursor read failure instead of substituting 0", async () => {
    vi.spyOn(prisma.indexerCursor, "findUnique").mockRejectedValueOnce(new Error("db connection lost"));

    const status = await checkIndexerLagAlert({
      latestLedger: 5000,
      deadLetterCount: 0,
      webhookUrl: "https://alerts.example.com/webhook",
      fetchFn: mockFetch,
    });

    expect(status.cursorLedger).toBeNull();
    expect(status.lag).toBeNull();
    expect(status.lagAlertTriggered).toBe(false);
    expect(status.collectionErrorAlertTriggered).toBe(true);
    expect(status.degraded).toBe(true);
    expect(status.collectionErrors).toEqual([{ source: "cursor", message: "db connection lost" }]);
    expect(dispatchedPayloads).toHaveLength(1);
    expect(dispatchedPayloads[0].payload.type).toBe("INDEXER_COLLECTION_FAILURE");
    expect(dispatchedPayloads[0].payload.severity).toBe("critical");
  });

  it("records RPC failure instead of setting latestLedger = cursorLedger", async () => {
    const status = await checkIndexerLagAlert({
      cursorLedger: 10_000,
      deadLetterCount: 0,
      rpcServer: {
        getLatestLedger: vi.fn().mockRejectedValue(new Error("RPC 503")),
      },
      webhookUrl: "https://alerts.example.com/webhook",
      fetchFn: mockFetch,
    });

    expect(status.latestLedger).toBeNull();
    expect(status.lag).toBeNull();
    expect(status.collectionErrorAlertTriggered).toBe(true);
    expect(status.collectionErrors).toEqual([{ source: "rpc", message: "RPC 503" }]);
    expect(dispatchedPayloads).toHaveLength(1);
    expect(dispatchedPayloads[0].payload.type).toBe("INDEXER_COLLECTION_FAILURE");
  });

  it("records dead-letter read failure instead of substituting 0", async () => {
    vi.spyOn(prisma.indexerDeadLetter, "count").mockRejectedValueOnce(new Error("table lock timeout"));

    const status = await checkIndexerLagAlert({
      cursorLedger: 10_000,
      latestLedger: 10_010,
      webhookUrl: "https://alerts.example.com/webhook",
      fetchFn: mockFetch,
    });

    expect(status.deadLetterCount).toBeNull();
    expect(status.deadLetterAlertTriggered).toBe(false);
    expect(status.collectionErrorAlertTriggered).toBe(true);
    expect(status.collectionErrors).toEqual([
      { source: "dead_letter", message: "table lock timeout" },
    ]);
    expect(dispatchedPayloads[0].payload.type).toBe("INDEXER_COLLECTION_FAILURE");
  });

  it("aborts slow alert webhooks using AbortSignal timeout", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const hangingFetch = vi.fn(
      (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted", "AbortError"));
          });
        }),
    );

    const status = await checkIndexerLagAlert({
      cursorLedger: 10_000,
      latestLedger: 12_000,
      deadLetterCount: 0,
      webhookUrl: "https://alerts.example.com/webhook",
      webhookTimeoutMs: 25,
      fetchFn: hangingFetch,
    });

    expect(status.alertsSent).toHaveLength(0);
    expect(hangingFetch).toHaveBeenCalledTimes(1);
    expect(consoleErrorSpy).toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it("deduplicates repeated alerts inside cooldown and sends resolution on recovery", async () => {
    const t0 = 1_700_000_000_000;

    // 1. Initial breach sends alert
    const first = await checkIndexerLagAlert({
      cursorLedger: 10_000,
      latestLedger: 11_500,
      deadLetterCount: 0,
      lagThreshold: 1000,
      cooldownMs: 60_000,
      now: t0,
      webhookUrl: "https://alerts.example.com/webhook",
      fetchFn: mockFetch,
    });
    expect(first.alertsSent).toHaveLength(1);
    expect(first.suppressedAlerts).toHaveLength(0);

    // 2. Repeated poll inside cooldown is suppressed
    const second = await checkIndexerLagAlert({
      cursorLedger: 10_000,
      latestLedger: 11_600,
      deadLetterCount: 0,
      lagThreshold: 1000,
      cooldownMs: 60_000,
      now: t0 + 10_000,
      webhookUrl: "https://alerts.example.com/webhook",
      fetchFn: mockFetch,
    });
    expect(second.alertsSent).toHaveLength(0);
    expect(second.suppressedAlerts).toEqual(["INDEXER_LAG"]);
    expect(dispatchedPayloads).toHaveLength(1);

    // 3. RPC failure while lag alert is active must NOT falsely resolve INDEXER_LAG
    const rpcDown = await checkIndexerLagAlert({
      cursorLedger: 10_000,
      deadLetterCount: 0,
      lagThreshold: 1000,
      cooldownMs: 60_000,
      now: t0 + 20_000,
      rpcServer: { getLatestLedger: vi.fn().mockRejectedValue(new Error("rpc down")) },
      webhookUrl: "https://alerts.example.com/webhook",
      fetchFn: mockFetch,
    });
    expect(rpcDown.resolvedAlerts).toEqual([]);
    expect(rpcDown.collectionErrorAlertTriggered).toBe(true);
    expect(dispatchedPayloads).toHaveLength(2);

    // 4. Recovery emits resolution notification for both alerts
    const recovered = await checkIndexerLagAlert({
      cursorLedger: 11_600,
      latestLedger: 11_610,
      deadLetterCount: 0,
      lagThreshold: 1000,
      cooldownMs: 60_000,
      now: t0 + 30_000,
      webhookUrl: "https://alerts.example.com/webhook",
      fetchFn: mockFetch,
    });
    expect(recovered.resolvedAlerts).toEqual(["INDEXER_LAG", "INDEXER_COLLECTION_FAILURE"]);
    expect(dispatchedPayloads).toHaveLength(3);
    expect(dispatchedPayloads[2].payload.type).toBe("INDEXER_ALERT_RESOLVED");
    expect(dispatchedPayloads[2].payload.severity).toBe("info");
  });
});
