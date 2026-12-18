import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ArbitratorQueue from "./ArbitratorQueue";
import { ApiError } from "../lib/api";

const h = vi.hoisted(() => ({
  wallet: {
    publicKey: "GARBITRATOR000000000000000000000000000000000000000000000000" as string | null,
    connecting: false,
    connect: vi.fn(),
    signMessage: vi.fn(async () => "sig"),
  },
  fetchArbitratorQueue: vi.fn(),
}));

vi.mock("../hooks/wallet-context", () => ({
  useWallet: () => h.wallet,
}));

vi.mock("../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api")>();
  return {
    ...actual,
    fetchArbitratorQueue: h.fetchArbitratorQueue,
  };
});

describe("ArbitratorQueue page (#528)", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    h.wallet.publicKey = "GARBITRATOR000000000000000000000000000000000000000000000000";
    h.fetchArbitratorQueue.mockReset();
  });

  it("renders assigned open disputes with approval progress and job links", async () => {
    h.fetchArbitratorQueue.mockResolvedValue({
      data: [
        {
          id: "disp-1",
          onChainId: 12,
          jobId: "job-1",
          raisedByAddress: "GCLIENT",
          reason: "Deliverable incomplete",
          status: "RAISED",
          createdAt: "2026-12-01T00:00:00.000Z",
          activeApprovalCount: 1,
          callerHasApproved: false,
          job: {
            id: "job-1",
            title: "Audit Soroban contract",
            escrowId: 42,
            asset: "USDC",
            totalAmount: "500",
            status: "DISPUTED",
          },
        },
      ],
      pagination: { total: 1, page: 1, limit: 20, totalPages: 1, hasMore: false },
      panelVersion: 1,
      threshold: 2,
    });

    render(
      <MemoryRouter>
        <ArbitratorQueue />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText("Audit Soroban contract")).toBeTruthy());
    expect(screen.getByText("Deliverable incomplete")).toBeTruthy();
    expect(screen.getByText(/Approvals: 1 \/ 2/)).toBeTruthy();
    expect(screen.getByText(/Needs your review/)).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Audit Soroban contract" }).getAttribute("href"),
    ).toBe("/jobs/job-1");
  });

  it("shows an empty state when no open disputes are queued", async () => {
    h.fetchArbitratorQueue.mockResolvedValue({
      data: [],
      pagination: { total: 0, page: 1, limit: 20, totalPages: 0, hasMore: false },
      panelVersion: 1,
      threshold: 2,
    });

    render(
      <MemoryRouter>
        <ArbitratorQueue />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(screen.getByText("No open disputes awaiting arbitration.")).toBeTruthy(),
    );
  });

  it("shows an authorization message when caller is not on the arbitrator panel", async () => {
    h.fetchArbitratorQueue.mockRejectedValue(
      new ApiError({ status: 403, message: "Forbidden" }),
    );

    render(
      <MemoryRouter>
        <ArbitratorQueue />
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(
        screen.getByText("Your connected wallet is not on the active arbitrator panel."),
      ).toBeTruthy(),
    );
  });
});
