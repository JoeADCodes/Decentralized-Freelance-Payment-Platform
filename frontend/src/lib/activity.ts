/**
 * activity.ts
 *
 * Turns the jobs an address takes part in into the summary the activity page
 * shows (issue #73): how many escrows are open, what has been released, and
 * how many jobs have completed.
 *
 * Kept pure and out of the page so the arithmetic is testable without a
 * wallet or a network — money is summed in integer base units (`bigint`) and
 * only formatted at the end, because adding decimals as JavaScript numbers is
 * how `0.1 + 0.2` becomes `0.30000000000000004` in a total.
 *
 * Contributor Notes:
 * - Released means the milestone row is `RELEASED`. The mirror has no partial
 *   amount, so a milestone that was released in part still counts as released
 *   in full here; the on-chain `released_amount` remains the authority.
 * - Amounts are totalled **per asset**: XLM and USDC cannot be added together.
 */

import { formatAmount, toBaseUnits, ASSETS } from "./assets";
import type { JobApi } from "./api";

/** Statuses in which the escrow still holds funds. */
const OPEN_STATUSES = new Set(["FUNDED", "ACTIVE", "DISPUTED"]);

const MILESTONE_RELEASED = "RELEASED";

/** A total for one asset, formatted at that asset's precision. */
export interface AssetTotal {
  symbol: string;
  /** Exact decimal string, e.g. `0.3`. */
  amount: string;
}

export interface ActivitySummary {
  /** Jobs the address is a party to, as client or freelancer. */
  totalJobs: number;
  /** Jobs currently holding funds in escrow. */
  activeEscrows: number;
  /** Jobs that reached `COMPLETED`. */
  completedJobs: number;
  /** Jobs taken on as the client. */
  asClient: number;
  /** Jobs taken on as the freelancer. */
  asFreelancer: number;
  /** Paid out / earned, per asset. */
  released: AssetTotal[];
  /** Still held in an open escrow, per asset. */
  locked: AssetTotal[];
}

/**
 * Decimals for an asset symbol, defaulting to 7 for a symbol this build does
 * not know (e.g. a job paid in an asset added to the backend but not here).
 * `getAsset` throws for an unknown symbol, which a read-only summary must not.
 */
function decimalsFor(symbol: string): number {
  return ASSETS.find((asset) => asset.symbol === symbol)?.decimals ?? 7;
}

/** The same job can only be listed once, even if a caller passes it twice. */
export function mergeJobs(...lists: JobApi[][]): JobApi[] {
  const byId = new Map<string, JobApi>();
  for (const job of lists.flat()) byId.set(job.id, job);
  return [...byId.values()];
}

function addTo(totals: Map<string, bigint>, symbol: string, base: bigint): void {
  totals.set(symbol, (totals.get(symbol) ?? 0n) + base);
}

/** Format each asset's base-unit total, in a stable order. */
function toAssetTotals(totals: Map<string, bigint>): AssetTotal[] {
  return [...totals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([symbol, base]) => ({ symbol, amount: formatAmount(base, decimalsFor(symbol)) }));
}

/**
 * Summarise the address's jobs.
 *
 * "Released" spans both roles on purpose — it is what the address has paid out
 * as a client and been paid as a freelancer — so the role counts are reported
 * alongside it rather than pretending the number means one of the two.
 *
 * A milestone can be partially released via `releasedAmount`: the amount
 * released so far. Only if `releasedAmount` equals `amount` (or status is
 * `RELEASED` with no `releasedAmount` set) is it fully released. Otherwise,
 * the released portion goes to released, and the remainder to locked (issue #175).
 */
export function summarizeActivity({
  asClient,
  asFreelancer,
}: {
  asClient: JobApi[];
  asFreelancer: JobApi[];
}): ActivitySummary {
  const jobs = mergeJobs(asClient, asFreelancer);
  const released = new Map<string, bigint>();
  const locked = new Map<string, bigint>();
  let activeEscrows = 0;
  let completedJobs = 0;

  for (const job of jobs) {
    const symbol = job.asset || "USDC";
    const decimals = decimalsFor(symbol);
    const isOpen = OPEN_STATUSES.has(job.status);

    if (isOpen) activeEscrows += 1;
    if (job.status === "COMPLETED") completedJobs += 1;

    const resolvedDispute = (job.disputes ?? []).find(
      (d) =>
        d.status === "RESOLVED" &&
        (d.freelancerShareBaseUnits != null || d.freelancerShare != null),
    );
    if (resolvedDispute) {
      const priorBase =
        resolvedDispute.priorReleasedBaseUnits != null
          ? BigInt(resolvedDispute.priorReleasedBaseUnits)
          : 0n;
      const freelancerShareBase =
        resolvedDispute.freelancerShareBaseUnits != null
          ? BigInt(resolvedDispute.freelancerShareBaseUnits)
          : resolvedDispute.freelancerShare != null
            ? toBaseUnits(String(resolvedDispute.freelancerShare), decimals)
            : 0n;
      const paidBase = priorBase + freelancerShareBase;
      if (paidBase > 0n) {
        addTo(released, symbol, paidBase);
      }
      continue;
    }

    for (const milestone of job.milestones ?? []) {
      const base = toBaseUnits(String(milestone.amount), decimals);
      const releases = milestone.releases ?? milestone.milestoneReleases;
      let freelancerPaidBase = 0n;
      let settledBase = 0n;

      if (Array.isArray(releases) && releases.length > 0) {
        for (const entry of releases) {
          const entryBase = BigInt(entry.amountBaseUnits);
          settledBase += entryBase;
          if (entry.action === "milestone_released" || entry.action === "milestone_settled") {
            freelancerPaidBase += entryBase;
          }
        }
        if (settledBase > base) settledBase = base;
        if (freelancerPaidBase > base) freelancerPaidBase = base;
      } else if (
        milestone.refunded === true ||
        milestone.reclaimed === true ||
        job.status === "REFUNDED"
      ) {
        // Reclaimed/refunded milestones settle back to the client; only any
        // prior partial release to the freelancer counts as earned.
        freelancerPaidBase = milestone.preResolutionReleasedAmount
          ? toBaseUnits(String(milestone.preResolutionReleasedAmount), decimals)
          : 0n;
        settledBase = base;
      } else {
        const releasedAmountStr = milestone.releasedAmount
          ? String(milestone.releasedAmount)
          : milestone.status === MILESTONE_RELEASED
            ? String(milestone.amount)
            : "0";
        freelancerPaidBase = toBaseUnits(releasedAmountStr, decimals);
        settledBase = freelancerPaidBase;
      }

      const lockedBase = base > settledBase ? base - settledBase : 0n;

      if (freelancerPaidBase > 0n) {
        addTo(released, symbol, freelancerPaidBase);
      }
      if (lockedBase > 0n && isOpen) {
        addTo(locked, symbol, lockedBase);
      }
    }
  }

  return {
    totalJobs: jobs.length,
    activeEscrows,
    completedJobs,
    asClient: asClient.length,
    asFreelancer: asFreelancer.length,
    released: toAssetTotals(released),
    locked: toAssetTotals(locked),
  };
}

const ACTION_LABELS: Record<string, string> = {
  created: "Escrow created",
  funded: "Escrow funded",
  milestones_updated: "Milestones updated",
  milestone_released: "Milestone released",
  milestone_reclaimed: "Milestone reclaimed",
  milestone_refunded: "Milestone refunded",
  milestone_settled: "Milestone settled",
  cancelled: "Escrow cancelled",
  dispute_opened: "Dispute opened",
  dispute_bond_updated: "Dispute bond updated",
  dispute_limit_updated: "Dispute limit updated",
  dispute_timeout_updated: "Dispute timeout updated",
  dispute_bond_refunded: "Dispute bond refunded",
  dispute_bond_forfeited: "Dispute bond forfeited",
  raised: "Dispute raised",
  approved: "Dispute approved",
  resolved: "Dispute resolved",
  dispute_resolved: "Dispute resolved",
  refunded: "Escrow refunded",
  rated: "Rating submitted",
  threshold_updated: "Approval threshold updated",
  arbitrator_added: "Arbitrator added",
  arbitrator_removed: "Arbitrator removed",
  code_updated: "Contract code updated",
  dispute_contract_updated: "Dispute contract updated",
  dispute_contract_proposed: "Dispute contract proposed",
  dispute_contract_cancelled: "Dispute contract cancelled",
  escrow_contract_proposed: "Escrow contract proposed",
  escrow_contract_updated: "Escrow contract updated",
  escrow_contract_cancelled: "Escrow contract cancelled",
};

/**
 * A readable label for an indexed event name. An event this build does not know
 * (a contract deployed ahead of the frontend) falls back to its name with the
 * underscores opened up rather than being hidden.
 */
export function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action.replace(/_/g, " ");
}

