/**
 * escrowLifecycleSimulation.test.ts
 *
 * Purely local arithmetic & invariant unit test for the escrow/dispute split
 * math (demoted from tests/e2e/lifecycle.test.ts per issue #545 so it is not
 * mistaken for an end-to-end contract/RPC test).
 *
 * For the real on-chain + RPC + indexer integration test, see
 * `tests/e2e/lifecycle.test.ts`.
 */
import { describe, expect, it } from "vitest";

describe("Escrow & Dispute Split Arithmetic Invariants (unit simulation)", () => {
  const initialClientBalance = 10_000n;
  const initialFreelancerBalance = 0n;
  const milestone1Amount = 400n;
  const milestone2Amount = 600n;
  const totalEscrowAmount = milestone1Amount + milestone2Amount; // 1000n
  const disputeClientShare = 250n;
  const disputeFreelancerShare = 350n;

  it("conserves total funds across fund, partial release, and arbitrated split", () => {
    const clientAfterFund = initialClientBalance - totalEscrowAmount;
    const escrowAfterFund = totalEscrowAmount;
    expect(clientAfterFund).toBe(9_000n);
    expect(escrowAfterFund).toBe(1_000n);

    const freelancerAfterRelease1 = initialFreelancerBalance + milestone1Amount;
    const escrowAfterRelease1 = escrowAfterFund - milestone1Amount;
    expect(freelancerAfterRelease1).toBe(400n);
    expect(escrowAfterRelease1).toBe(600n);

    expect(disputeClientShare + disputeFreelancerShare).toBe(escrowAfterRelease1);
    const finalClient = clientAfterFund + disputeClientShare;
    const finalFreelancer = freelancerAfterRelease1 + disputeFreelancerShare;
    const finalEscrow = escrowAfterRelease1 - (disputeClientShare + disputeFreelancerShare);

    expect(finalClient).toBe(9_250n);
    expect(finalFreelancer).toBe(750n);
    expect(finalEscrow).toBe(0n);
    expect(initialClientBalance - finalClient).toBe(finalFreelancer - initialFreelancerBalance);
  });
});
