/**
 * Pure bigint reputation formatting helpers (#526).
 *
 * Contract aggregates (`total_score`, `weight`, `count`) are u64/i128 integers
 * that can exceed `Number.MAX_SAFE_INTEGER` (2^53 - 1). Converting them to
 * IEEE-754 `Number` loses precision and can misstate scores or produce
 * `NaN`/`Infinity` when `weight` is zero. All division and rounding here stays
 * in `bigint` arithmetic.
 */

export interface ReputationAggregateLike {
  total_score: bigint;
  weight: bigint;
  count: bigint;
}

/**
 * Compute and format the weighted average rating from a contract aggregate
 * using exact `bigint` arithmetic with half-up rounding.
 *
 * Returns `null` when both `weight` and `count` are zero ("No ratings yet.").
 */
export function formatReputationAverage(
  reputation: ReputationAggregateLike | null | undefined,
  decimals = 2,
): string | null {
  if (!reputation) return null;

  const denominator =
    reputation.weight > 0n
      ? reputation.weight
      : reputation.count > 0n
        ? reputation.count
        : 0n;

  if (denominator <= 0n) return null;

  const safeDecimals = Math.max(0, Math.floor(decimals));
  const scale = 10n ** BigInt(safeDecimals);
  const sign = reputation.total_score < 0n ? "-" : "";
  const absTotal =
    reputation.total_score < 0n ? -reputation.total_score : reputation.total_score;

  // Half-up rounding: floor((absTotal * scale + denominator / 2) / denominator)
  const scaled = (absTotal * scale + denominator / 2n) / denominator;

  if (safeDecimals === 0) {
    return `${sign}${scaled.toString()}`;
  }

  const whole = scaled / scale;
  const frac = (scaled % scale).toString().padStart(safeDecimals, "0");
  return `${sign}${whole.toString()}.${frac}`;
}
