/**
 * ArbitratorQueue.tsx
 *
 * Work queue for active arbitrator panel members (#528). Lists open disputes
 * (`RAISED` and `UNDER_REVIEW`) with approval progress, caller vote status,
 * and direct links to each job's dispute resolution view.
 */

import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import Layout from "../components/Layout";
import StatusBadge from "../components/StatusBadge";
import { useWallet } from "../hooks/wallet-context";
import {
  ApiError,
  fetchArbitratorQueue,
  type ArbitratorQueueResponseApi,
} from "../lib/api";

export default function ArbitratorQueue() {
  const { publicKey, connecting, connect } = useWallet();
  const [queue, setQueue] = useState<ArbitratorQueueResponseApi | null>(null);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);

  useEffect(() => {
    if (!publicKey) {
      setQueue(null);
      setError(null);
      setForbidden(false);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setForbidden(false);

    void (async () => {
      try {
        const data = await fetchArbitratorQueue(
          publicKey,
          { page, limit: 20 },
          controller.signal,
        );
        setQueue(data);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        if (
          (err instanceof ApiError && err.status === 403) ||
          (typeof err === "object" && err !== null && "status" in err && (err as { status: unknown }).status === 403)
        ) {
          setForbidden(true);
          return;
        }
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    })();

    return () => controller.abort();
  }, [publicKey, page]);

  return (
    <Layout>
      <h1>Arbitrator Queue</h1>
      <p className="muted">
        Open disputes awaiting panel review and multi-arbitrator approval.
      </p>

      {!publicKey && (
        <p>
          <button onClick={() => void connect()} disabled={connecting}>
            {connecting ? "Connecting…" : "Connect your wallet"}
          </button>{" "}
          to check your assigned disputes.
        </p>
      )}

      {publicKey && loading && <p>Loading arbitrator queue…</p>}

      {publicKey && forbidden && (
        <p role="alert" className="alert alert-error">
          Your connected wallet is not on the active arbitrator panel.
        </p>
      )}

      {publicKey && error && (
        <p role="alert" className="alert alert-error">
          {error}
        </p>
      )}

      {publicKey && !loading && !forbidden && !error && queue && (
        <>
          {queue.data.length === 0 ? (
            <p className="muted">No open disputes awaiting arbitration.</p>
          ) : (
            <div className="stack">
              {queue.data.map((item) => (
                <article key={item.id} className="card">
                  <div style={{ display: "flex", justifyContent: "space-between", gap: "1rem" }}>
                    <div>
                      <h2>
                        <Link to={`/jobs/${item.jobId}`}>{item.job.title}</Link>
                      </h2>
                      <p className="muted">
                        Dispute #{item.onChainId ?? "—"} · {item.job.totalAmount} {item.job.asset}
                      </p>
                    </div>
                    <StatusBadge status={item.status} />
                  </div>
                  <p>{item.reason || "No reason provided."}</p>
                  <p className="muted">
                    Approvals: {item.activeApprovalCount}
                    {queue.threshold !== null ? ` / ${queue.threshold}` : ""} ·{" "}
                    {item.callerHasApproved ? "You voted" : "Needs your review"}
                  </p>
                </article>
              ))}
            </div>
          )}

          {queue.pagination.totalPages > 1 && (
            <div style={{ display: "flex", gap: "0.75rem", marginTop: "1rem" }}>
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                Previous
              </button>
              <span>
                Page {queue.pagination.page} of {queue.pagination.totalPages}
              </span>
              <button
                type="button"
                disabled={!queue.pagination.hasMore}
                onClick={() => setPage((p) => p + 1)}
              >
                Next
              </button>
            </div>
          )}
        </>
      )}
    </Layout>
  );
}
