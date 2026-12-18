import { describe, expect, it } from "vitest";
import { formatReputationAverage } from "./reputation";

describe("formatReputationAverage (#526)", () => {
  it("returns null for null/undefined or zero weight and zero count", () => {
    expect(formatReputationAverage(null)).toBeNull();
    expect(formatReputationAverage(undefined)).toBeNull();
    expect(
      formatReputationAverage({ total_score: 0n, weight: 0n, count: 0n }),
    ).toBeNull();
    expect(
      formatReputationAverage({ total_score: 100n, weight: 0n, count: 0n }),
    ).toBeNull();
  });

  it("formats normal weighted averages with half-up rounding to 2 decimals", () => {
    expect(
      formatReputationAverage({ total_score: 9n, weight: 2n, count: 2n }),
    ).toBe("4.50");
    expect(
      formatReputationAverage({ total_score: 10n, weight: 3n, count: 3n }),
    ).toBe("3.33");
    expect(
      formatReputationAverage({ total_score: 20n, weight: 6n, count: 2n }),
    ).toBe("3.33");
    expect(
      formatReputationAverage({ total_score: 14n, weight: 3n, count: 3n }),
    ).toBe("4.67");
  });

  it("falls back to count when weight is zero (legacy unweighted aggregates)", () => {
    expect(
      formatReputationAverage({ total_score: 8n, weight: 0n, count: 2n }),
    ).toBe("4.00");
  });

  it("preserves exact precision for values above Number.MAX_SAFE_INTEGER and u64::MAX", () => {
    // 10^18 is well above Number.MAX_SAFE_INTEGER (9.007e15) and divisible by 200.
    // total_score = 4.505 * weight -> rounds half-up to 4.51.
    const largeWeight = 1_000_000_000_000_000_000n;
    const totalScore = (largeWeight * 901n) / 200n; // exact 4.505 * largeWeight
    expect(
      formatReputationAverage({
        total_score: totalScore,
        weight: largeWeight,
        count: 10n,
      }),
    ).toBe("4.51");

    // Near u64::MAX (18_446_744_073_709_551_615n)
    const u64MaxWeight = 18_446_744_073_709_551_615n;
    const u64MaxScore = 4n * u64MaxWeight + u64MaxWeight / 4n; // 4.25
    expect(
      formatReputationAverage({
        total_score: u64MaxScore,
        weight: u64MaxWeight,
        count: 100n,
      }),
    ).toBe("4.25");
  });
});
