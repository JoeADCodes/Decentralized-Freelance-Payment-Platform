import { describe, expect, it, vi } from "vitest";
import {
  Account,
  Keypair,
  Networks,
  SorobanDataBuilder,
  SorobanRpc,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import {
  DisputeClient,
  DisputeStatus,
  EscrowClient,
  EscrowStatus,
  ReputationClient,
  SdkSimulationError,
  SdkSubmissionError,
  SdkTransactionFailedError,
  SdkTransactionTimeoutError,
  createRpcServer,
  invokeAndSubmit,
  parseAddress,
  parseAddressVec,
  parseBool,
  parseDisputeData,
  parseEscrowData,
  parseI128,
  parsePendingContractChange,
  parseRating,
  parseReputationAggregate,
  parseU32,
  parseU64,
  pollTransaction,
  scAddress,
  scAddressVec,
  scBool,
  scBytesN32,
  scI128,
  scString,
  scSymbol,
  scU32,
  scU64,
  simulateContractCall,
  milestonesToScVal,
} from "../index";

const ADDR_1 = Keypair.random().publicKey();
const ADDR_2 = Keypair.random().publicKey();
const ADDR_3 = Keypair.random().publicKey();
const ESCROW_CONTRACT = "CALNRFGMUI7MLNLWO445U2BSDENF6DENURHXXFFRT6PV5GSOQX7GZGP7";
const DISPUTE_CONTRACT = "CB24TF5GPP7EA6VWK4KZWBHHSY6FWNV3DKOGSZSDK347EODGGNPN7IMF";
const REPUTATION_CONTRACT = "CA5GXR4LVH5DYGB2RZDFAM3VNJW6LQ5EKUKURSLZBJGAH7LFJAOHKSET";
const TOKEN_CONTRACT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

function scMap(entries: Array<[string, xdr.ScVal]>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    entries.map(([key, val]) => new xdr.ScMapEntry({ key: scSymbol(key), val })),
  );
}

describe("Additional ScVal encoders", () => {
  it("encodes scAddressVec as Vec<Address>", () => {
    const val = scAddressVec([ADDR_1, ADDR_2]);
    expect(val.switch()).toBe(xdr.ScValType.scvVec());
    expect(val.vec()).toHaveLength(2);
  });

  it("encodes scBytesN32 from 64-char hex, 0x-prefixed hex, and Uint8Array", () => {
    const hex = "ab".repeat(32);
    const v1 = scBytesN32(hex);
    const v2 = scBytesN32(`0x${hex}`);
    const v3 = scBytesN32(new Uint8Array(32).fill(0xab));
    expect(v1.switch()).toBe(xdr.ScValType.scvBytes());
    expect(v2.bytes()).toEqual(v1.bytes());
    expect(v3.bytes()).toEqual(v1.bytes());
  });

  it("rejects invalid scBytesN32 inputs", () => {
    expect(() => scBytesN32("deadbeef")).toThrow(RangeError);
    expect(() => scBytesN32(new Uint8Array(16))).toThrow(RangeError);
  });
});

describe("Complete contract client builders", () => {
  it("EscrowClient covers state-changing, admin, and view entrypoints", () => {
    const client = new EscrowClient(ESCROW_CONTRACT);

    expect(client.resolve(1n, 50n, 50n).method).toBe("resolve");
    expect(client.claimStalledDispute(1n).method).toBe("claim_stalled_dispute");
    expect(client.init(ADDR_1, DISPUTE_CONTRACT).method).toBe("init");
    expect(client.setDisputeTimeout(86400).method).toBe("set_dispute_timeout");
    expect(client.setDisputeBond(1000n).method).toBe("set_dispute_bond");
    expect(client.setMaxActiveDisputes(5).method).toBe("set_max_active_disputes");
    expect(client.forfeitDisputeBond(1n, ADDR_2).method).toBe("forfeit_dispute_bond");
    expect(client.setDisputeContract(DISPUTE_CONTRACT).method).toBe("set_dispute_contract");
    expect(client.applyDisputeContract().args).toEqual([]);
    expect(client.cancelDisputeContractChange().args).toEqual([]);
    expect(client.setCode("00".repeat(32)).method).toBe("set_code");
    expect(client.pause().args).toEqual([]);
    expect(client.unpause().args).toEqual([]);

    expect(client.isPaused().method).toBe("is_paused");
    expect(client.get(1n).method).toBe("get");
    expect(client.disputeDeadline(1n).method).toBe("dispute_deadline");
    expect(client.getAdmin().method).toBe("get_admin");
    expect(client.disputeContract().method).toBe("dispute_contract");
    expect(client.pendingDisputeContract().method).toBe("pending_dispute_contract");
    expect(client.disputeTimeoutSeconds().method).toBe("dispute_timeout_seconds");
    expect(client.disputeBond().method).toBe("dispute_bond");
    expect(client.maxActiveDisputes().method).toBe("max_active_disputes");
    expect(client.activeDisputeCount(ADDR_1).method).toBe("active_dispute_count");
    expect(client.getDisputeBond(1n).method).toBe("get_dispute_bond");
    expect(client.validateResolutionSplit(100n, 40n, 60n).args).toHaveLength(3);
  });

  it("DisputeClient covers state-changing, admin, and view entrypoints", () => {
    const client = new DisputeClient(DISPUTE_CONTRACT);

    expect(client.init(ADDR_1, [ADDR_2, ADDR_3], 2).args).toHaveLength(3);
    expect(client.setPanel([ADDR_2, ADDR_3], 2).args).toHaveLength(2);
    expect(client.addArbitrator(ADDR_2).method).toBe("add_arbitrator");
    expect(client.removeArbitrator(ADDR_3).method).toBe("remove_arbitrator");
    expect(client.setThreshold(1).method).toBe("set_threshold");
    expect(client.setCode("11".repeat(32)).method).toBe("set_code");
    expect(client.pause().method).toBe("pause");
    expect(client.unpause().method).toBe("unpause");

    expect(client.isPaused().method).toBe("is_paused");
    expect(client.get(5n).method).toBe("get");
    expect(client.disputeFor(ESCROW_CONTRACT, 5n).args).toHaveLength(2);
    expect(client.arbitrators().method).toBe("arbitrators");
    expect(client.threshold().method).toBe("threshold");
    expect(client.panelVersion().method).toBe("panel_version");
    expect(client.getAdmin().method).toBe("get_admin");
  });

  it("ReputationClient covers state-changing, admin, and view entrypoints", () => {
    const client = new ReputationClient(REPUTATION_CONTRACT);

    expect(client.init(ADDR_1, ESCROW_CONTRACT).args).toHaveLength(2);
    expect(client.setEscrowContract(ESCROW_CONTRACT).method).toBe("set_escrow_contract");
    expect(client.applyEscrowContract().args).toEqual([]);
    expect(client.cancelEscrowContractChange().args).toEqual([]);
    expect(client.setCode("22".repeat(32)).method).toBe("set_code");

    expect(client.getAdmin().method).toBe("get_admin");
    expect(client.escrowContract().method).toBe("escrow_contract");
    expect(client.getAggregate(ADDR_2).method).toBe("get_aggregate");
    expect(client.getRating(ADDR_1, 7n).args).toHaveLength(2);
  });
});

describe("Result parsers", () => {
  it("parses primitive ScVal return values", () => {
    expect(parseBool(scBool(true))).toBe(true);
    expect(parseU32(scU32(7))).toBe(7);
    expect(parseU64(scU64(99n))).toBe(99n);
    expect(parseI128(scI128(123456n))).toBe(123456n);
    expect(parseAddress(scAddress(ADDR_1))).toBe(ADDR_1);
    expect(parseAddressVec(scAddressVec([ADDR_1, ADDR_2]))).toEqual([ADDR_1, ADDR_2]);
  });

  it("parses EscrowData", () => {
    const val = scMap([
      ["client", scAddress(ADDR_1)],
      ["created_at", scU64(1700000000n)],
      ["expiry", scU64(1700864000n)],
      ["freelancer", scAddress(ADDR_2)],
      ["milestones", milestonesToScVal([{ amount: 1000n, deadline: 1700500000n }])],
      ["status", xdr.ScVal.scvVec([scSymbol("Active")])],
      ["token", scAddress(TOKEN_CONTRACT)],
      ["total_amount", scI128(1000n)],
    ]);

    const parsed = parseEscrowData(val);
    expect(parsed.client).toBe(ADDR_1);
    expect(parsed.freelancer).toBe(ADDR_2);
    expect(parsed.token).toBe(TOKEN_CONTRACT);
    expect(parsed.totalAmount).toBe(1000n);
    expect(parsed.status).toBe(EscrowStatus.Active);
    expect(parsed.milestones).toHaveLength(1);
    expect(parsed.milestones[0].amount).toBe(1000n);
  });

  it("parses DisputeData, Rating, ReputationAggregate, and PendingContractChange", () => {
    const disputeVal = scMap([
      ["client_share", scI128(300n)],
      ["escrow_contract", scAddress(ESCROW_CONTRACT)],
      ["escrow_id", scU64(42n)],
      ["freelancer_share", scI128(700n)],
      ["raised_at", scU64(1700001000n)],
      ["raised_by", scAddress(ADDR_1)],
      ["reason", scString("Missed deliverable")],
      ["status", xdr.ScVal.scvVec([scSymbol("Resolved")])],
    ]);
    const dispute = parseDisputeData(disputeVal);
    expect(dispute.escrowId).toBe(42n);
    expect(dispute.status).toBe(DisputeStatus.Resolved);
    expect(dispute.clientShare).toBe(300n);
    expect(dispute.freelancerShare).toBe(700n);

    const ratingVal = scMap([
      ["escrow_id", scU64(42n)],
      ["ratee", scAddress(ADDR_2)],
      ["rater", scAddress(ADDR_1)],
      ["score", scU32(5)],
      ["submitted_at", scU64(1700002000n)],
    ]);
    expect(parseRating(ratingVal)).toEqual({
      rater: ADDR_1,
      ratee: ADDR_2,
      escrowId: 42n,
      score: 5,
      submittedAt: 1700002000n,
    });

    const aggVal = scMap([
      ["count", scU64(3n)],
      ["total_score", scU64(140000000n)],
      ["weight", scU64(30000000n)],
    ]);
    expect(parseReputationAggregate(aggVal)).toEqual({
      totalScore: 140000000n,
      weight: 30000000n,
      count: 3n,
    });

    expect(parsePendingContractChange(xdr.ScVal.scvVoid())).toBeNull();
    const pendingVal = scMap([
      ["effective_at", scU64(1700100000n)],
      ["new_contract", scAddress(DISPUTE_CONTRACT)],
    ]);
    expect(parsePendingContractChange(pendingVal)).toEqual({
      newContract: DISPUTE_CONTRACT,
      effectiveAt: 1700100000n,
    });
  });
});

describe("High-level RPC simulate, submit, and poll helpers", () => {
  it("createRpcServer configures allowHttp from http:// URL", () => {
    const srv = createRpcServer({
      rpcUrl: "http://localhost:8000/soroban/rpc",
      networkPassphrase: Networks.STANDALONE,
    });
    expect(srv).toBeInstanceOf(SorobanRpc.Server);
  });

  it("simulateContractCall parses view results and maps contract errors", async () => {
    const fakeServer = {
      simulateTransaction: vi.fn().mockResolvedValue({
        id: "sim-1",
        latestLedger: 100,
        minResourceFee: "100",
        result: {
          retval: nativeToScVal(42n, { type: "u64" }),
          auth: [],
        },
        transactionData: new xdr.SorobanTransactionData({
          ext: new xdr.ExtensionPoint(0),
          resources: new xdr.SorobanResources({
            footprint: new xdr.LedgerFootprint({ readOnly: [], readWrite: [] }),
            instructions: 0,
            diskReadBytes: 0,
            writeBytes: 0,
          }),
          resourceFee: xdr.Int64.fromString("0"),
        }),
      }),
    } as unknown as SorobanRpc.Server;

    const escrow = new EscrowClient(ESCROW_CONTRACT);
    const res = await simulateContractCall(
      fakeServer,
      escrow.disputeTimeoutSeconds(),
      { networkPassphrase: Networks.TESTNET, contractType: "escrow" },
      parseU64,
    );
    expect(res.result).toBe(42n);

    const errServer = {
      simulateTransaction: vi.fn().mockResolvedValue({
        id: "sim-err",
        latestLedger: 100,
        error: "HostError: Error(Contract, #19)",
      }),
    } as unknown as SorobanRpc.Server;

    await expect(
      simulateContractCall(errServer, escrow.fund(1n), {
        networkPassphrase: Networks.TESTNET,
        contractType: "escrow",
      }),
    ).rejects.toThrowError(SdkSimulationError);
  });

  it("invokeAndSubmit executes build -> simulate -> sign -> send -> poll lifecycle", async () => {
    const kp = Keypair.random();
    const account = new Account(kp.publicKey(), "1");
    const escrow = new EscrowClient(ESCROW_CONTRACT);

    const txData = new SorobanDataBuilder();

    const getTransaction = vi
      .fn()
      .mockResolvedValueOnce({ status: SorobanRpc.Api.GetTransactionStatus.NOT_FOUND })
      .mockResolvedValueOnce({
        status: SorobanRpc.Api.GetTransactionStatus.SUCCESS,
        ledger: 500,
        returnValue: scU64(1n),
      });

    const fakeServer = {
      getAccount: vi.fn().mockResolvedValue(account),
      simulateTransaction: vi.fn().mockResolvedValue({
        _parsed: true,
        id: "sim-ok",
        latestLedger: 499,
        minResourceFee: "100",
        result: { retval: scU64(1n), auth: [] },
        transactionData: txData,
      }),
      sendTransaction: vi.fn().mockResolvedValue({
        status: "PENDING",
        hash: "abc123",
      }),
      getTransaction,
    } as unknown as SorobanRpc.Server;

    const result = await invokeAndSubmit(
      fakeServer,
      escrow.create({
        client: kp.publicKey(),
        freelancer: ADDR_2,
        token: TOKEN_CONTRACT,
        milestones: [{ amount: 100n, deadline: 1700000000n }],
        expiry: 1700500000n,
      }),
      {
        networkPassphrase: Networks.STANDALONE,
        sourceAddress: kp.publicKey(),
        pollIntervalMs: 1,
        maxPollAttempts: 5,
        signTransaction: async (txXdr, { networkPassphrase }) => {
          const parsed = TransactionBuilder.fromXDR(txXdr, networkPassphrase);
          parsed.sign(kp);
          return parsed.toXDR();
        },
      },
      parseU64,
    );

    expect(result.status).toBe("SUCCESS");
    expect(result.hash).toBe("abc123");
    expect(result.result).toBe(1n);
    expect(getTransaction).toHaveBeenCalledTimes(2);
  });

  it("handles submission errors, failed transactions, and poll timeouts", async () => {
    const kp = Keypair.random();
    const account = new Account(kp.publicKey(), "1");
    const escrow = new EscrowClient(ESCROW_CONTRACT);
    const txData = new SorobanDataBuilder();

    const rejectServer = {
      getAccount: vi.fn().mockResolvedValue(account),
      simulateTransaction: vi.fn().mockResolvedValue({
        _parsed: true,
        id: "sim-ok",
        latestLedger: 1,
        minResourceFee: "100",
        result: { retval: xdr.ScVal.scvVoid(), auth: [] },
        transactionData: txData,
      }),
      sendTransaction: vi.fn().mockResolvedValue({ status: "ERROR", hash: "bad" }),
    } as unknown as SorobanRpc.Server;

    await expect(
      invokeAndSubmit(rejectServer, escrow.fund(1n), {
        networkPassphrase: Networks.STANDALONE,
        sourceAddress: kp.publicKey(),
        signTransaction: async (x) => x,
      }),
    ).rejects.toThrowError(SdkSubmissionError);

    const failedPollServer = {
      getTransaction: vi.fn().mockResolvedValue({ status: SorobanRpc.Api.GetTransactionStatus.FAILED }),
    } as unknown as SorobanRpc.Server;
    await expect(
      pollTransaction(failedPollServer, "h1", { pollIntervalMs: 1, maxPollAttempts: 2 }),
    ).rejects.toThrowError(SdkTransactionFailedError);

    const timeoutPollServer = {
      getTransaction: vi
        .fn()
        .mockResolvedValue({ status: SorobanRpc.Api.GetTransactionStatus.NOT_FOUND }),
    } as unknown as SorobanRpc.Server;
    await expect(
      pollTransaction(timeoutPollServer, "h2", { pollIntervalMs: 1, maxPollAttempts: 2 }),
    ).rejects.toThrowError(SdkTransactionTimeoutError);
  });
});
