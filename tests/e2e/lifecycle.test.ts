/**
 * tests/e2e/lifecycle.test.ts
 *
 * Real end-to-end integration test for the Soroban escrow, dispute, and
 * reputation contracts + backend indexer alignment (issues #278, #545).
 *
 * Exercises the full on-chain & indexer workflow against a live Soroban RPC
 * (stellar-standalone or testnet):
 *   1. Fund fresh accounts via Friendbot.
 *   2. Upload & deploy escrow, dispute, and reputation WASMs + native XLM SAC.
 *   3. Initialize contracts (`dispute.init`, `escrow.init`, `reputation.init`).
 *   4. Create and fund an escrow (`escrow.create`, `escrow.fund`).
 *   5. Assert error/revert case: unauthorized `release_milestone` by freelancer fails.
 *   6. Release milestone 0 (`escrow.release_milestone`) and verify balances/state.
 *   7. Open dispute (`escrow.open_dispute`), raise (`dispute.raise`), approve &
 *      arbitrate split (`dispute.approve` + `dispute.arbitrate`), verifying zero
 *      funds remain trapped in the escrow contract.
 *   8. Submit reputation rating (`reputation.submit`) and verify on-chain aggregate.
 *   9. Run backend `processContractEvents` against the real Soroban RPC events
 *      and assert backend store state matches on-chain state.
 *
 * Skips locally ONLY when `E2E_REQUIRE_LIVE !== "true"` and Soroban RPC or
 * compiled contract WASMs are unavailable. In CI (`E2E_REQUIRE_LIVE=true`),
 * missing RPC or WASMs fails the suite immediately.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  Operation,
  SorobanRpc,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  processContractEvents,
  type CursorStore,
  type IndexerStore,
  type SorobanEventSource,
} from "../../backend/src/indexer";

const SOROBAN_RPC_URL =
  process.env.SOROBAN_RPC_URL || "http://localhost:8000/soroban/rpc";
const FRIENDBOT_URL =
  process.env.FRIENDBOT_URL ||
  `${new URL(SOROBAN_RPC_URL).origin}/friendbot`;
const NETWORK_PASSPHRASE =
  process.env.STELLAR_NETWORK_PASSPHRASE ||
  (process.env.STELLAR_NETWORK === "testnet"
    ? Networks.TESTNET
    : Networks.STANDALONE);
const E2E_REQUIRE_LIVE = process.env.E2E_REQUIRE_LIVE === "true";

const REPO_ROOT = path.resolve(__dirname, "../..");
const WASM_DIR = path.join(
  REPO_ROOT,
  "contracts/target/wasm32v1-none/release",
);
const ESCROW_WASM_PATH = path.join(WASM_DIR, "escrow_contract.wasm");
const DISPUTE_WASM_PATH = path.join(WASM_DIR, "dispute_contract.wasm");
const REPUTATION_WASM_PATH = path.join(WASM_DIR, "reputation_contract.wasm");

function hasCompiledWasms(): boolean {
  return (
    existsSync(ESCROW_WASM_PATH) &&
    existsSync(DISPUTE_WASM_PATH) &&
    existsSync(REPUTATION_WASM_PATH)
  );
}

async function checkRpcHealth(server: SorobanRpc.Server): Promise<boolean> {
  try {
    const health = await server.getHealth();
    return health.status === "healthy";
  } catch {
    return false;
  }
}

async function fundWithFriendbot(publicKey: string): Promise<void> {
  const url = `${FRIENDBOT_URL}?addr=${encodeURIComponent(publicKey)}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Friendbot failed for ${publicKey}: ${res.status} ${await res.text()}`);
  }
}

async function submitSorobanTx(
  server: SorobanRpc.Server,
  signer: Keypair,
  op: xdr.Operation,
): Promise<{ hash: string; ledger: number; returnValue?: xdr.ScVal }> {
  const account = await server.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(op)
    .setTimeout(60)
    .build();

  const prepared = await server.prepareTransaction(tx);
  prepared.sign(signer);

  const sendRes = await server.sendTransaction(prepared);
  if (sendRes.status === "ERROR") {
    throw new Error(`sendTransaction failed: ${JSON.stringify(sendRes.errorResult)}`);
  }

  for (let i = 0; i < 40; i++) {
    const txRes = await server.getTransaction(sendRes.hash);
    if (txRes.status === SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
      return {
        hash: sendRes.hash,
        ledger: txRes.ledger,
        returnValue: txRes.returnValue,
      };
    }
    if (txRes.status === SorobanRpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`Transaction ${sendRes.hash} failed on-chain`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for transaction ${sendRes.hash}`);
}

async function readContractView(
  server: SorobanRpc.Server,
  caller: Keypair,
  contractId: string,
  method: string,
  ...args: xdr.ScVal[]
): Promise<unknown> {
  const account = await server.getAccount(caller.publicKey());
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!SorobanRpc.Api.isSimulationSuccess(sim) || !sim.result) {
    throw new Error(
      `Simulation failed for ${method}: ${SorobanRpc.Api.isSimulationError(sim) ? sim.error : "unknown"}`,
    );
  }
  return scValToNative(sim.result.retval);
}

async function deployWasmContract(
  server: SorobanRpc.Server,
  deployer: Keypair,
  wasmPath: string,
  constructorArgs: xdr.ScVal[],
): Promise<string> {
  const wasm = readFileSync(wasmPath);
  const uploadRes = await submitSorobanTx(
    server,
    deployer,
    Operation.uploadContractWasm({ wasm }),
  );
  if (!uploadRes.returnValue) {
    throw new Error(`Missing wasmHash return value for ${wasmPath}`);
  }
  const wasmHash = uploadRes.returnValue.bytes();

  const createRes = await submitSorobanTx(
    server,
    deployer,
    Operation.createContract({
      address: Address.fromString(deployer.publicKey()),
      wasmHash,
      constructorArgs,
    }),
  );
  if (!createRes.returnValue) {
    throw new Error(`Missing contractId return value for ${wasmPath}`);
  }
  return Address.fromScVal(createRes.returnValue).toString();
}

const server = new SorobanRpc.Server(SOROBAN_RPC_URL, {
  allowHttp: SOROBAN_RPC_URL.startsWith("http://"),
});

const rpcHealthy = await checkRpcHealth(server);
const wasmsPresent = hasCompiledWasms();
const canRunLive = rpcHealthy && wasmsPresent;

if (E2E_REQUIRE_LIVE && !canRunLive) {
  throw new Error(
    `E2E_REQUIRE_LIVE=true but prerequisites are not met (rpcHealthy=${rpcHealthy}, wasmsPresent=${wasmsPresent}). ` +
      `Start stellar-standalone and build contracts with \`stellar contract build\`.`,
  );
}

describe.skipIf(!canRunLive)("Complete Escrow, Dispute & Reputation E2E (Live Soroban RPC)", () => {
  const admin = Keypair.random();
  const client = Keypair.random();
  const freelancer = Keypair.random();
  const arbitrator = Keypair.random();

  let xlmTokenId: string;
  let escrowId: string;
  let disputeId: string;
  let reputationId: string;
  let startLedger = 0;

  let createdEscrowId: bigint;
  let createdDisputeId: bigint;
  const txHashes: string[] = [];

  const milestone1Amount = 400n;
  const milestone2Amount = 600n;
  const disputeClientShare = 250n;
  const disputeFreelancerShare = 350n;

  beforeAll(async () => {
    const tip = await server.getLatestLedger();
    startLedger = tip.sequence;

    await Promise.all([
      fundWithFriendbot(admin.publicKey()),
      fundWithFriendbot(client.publicKey()),
      fundWithFriendbot(freelancer.publicKey()),
      fundWithFriendbot(arbitrator.publicKey()),
    ]);

    xlmTokenId = Asset.native().contractId(NETWORK_PASSPHRASE);
    try {
      await submitSorobanTx(
        server,
        admin,
        Operation.createStellarAssetContract({ asset: Asset.native() }),
      );
    } catch {
      // SAC may already be deployed on this network instance
    }

    const adminVal = new Address(admin.publicKey()).toScVal();
    disputeId = await deployWasmContract(server, admin, DISPUTE_WASM_PATH, [adminVal]);
    escrowId = await deployWasmContract(server, admin, ESCROW_WASM_PATH, [adminVal]);
    reputationId = await deployWasmContract(server, admin, REPUTATION_WASM_PATH, [adminVal]);

    const disputeContract = new Contract(disputeId);
    await submitSorobanTx(
      server,
      admin,
      disputeContract.call(
        "init",
        adminVal,
        nativeToScVal([new Address(arbitrator.publicKey())], { type: "vec" }),
        nativeToScVal(1, { type: "u32" }),
      ),
    );

    const escrowContract = new Contract(escrowId);
    await submitSorobanTx(
      server,
      admin,
      escrowContract.call("init", adminVal, new Address(disputeId).toScVal()),
    );

    const reputationContract = new Contract(reputationId);
    await submitSorobanTx(
      server,
      admin,
      reputationContract.call("init", adminVal, new Address(escrowId).toScVal()),
    );
  }, 120_000);

  it("creates and funds an escrow on-chain, then rejects unauthorized milestone release", async () => {
    const escrowContract = new Contract(escrowId);
    const nowSec = BigInt(Math.floor(Date.now() / 1000));

    const m1 = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("amount"), val: nativeToScVal(milestone1Amount, { type: "i128" }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("deadline"), val: nativeToScVal(nowSec + 86400n, { type: "u64" }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("released"), val: xdr.ScVal.scvBool(false) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("released_amount"), val: nativeToScVal(0n, { type: "i128" }) }),
    ]);
    const m2 = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("amount"), val: nativeToScVal(milestone2Amount, { type: "i128" }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("deadline"), val: nativeToScVal(nowSec + 172800n, { type: "u64" }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("released"), val: xdr.ScVal.scvBool(false) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("released_amount"), val: nativeToScVal(0n, { type: "i128" }) }),
    ]);

    const createRes = await submitSorobanTx(
      server,
      client,
      escrowContract.call(
        "create",
        new Address(client.publicKey()).toScVal(),
        new Address(freelancer.publicKey()).toScVal(),
        new Address(xlmTokenId).toScVal(),
        xdr.ScVal.scvVec([m1, m2]),
        nativeToScVal(nowSec + 604800n, { type: "u64" }),
      ),
    );
    txHashes.push(createRes.hash);
    createdEscrowId = BigInt(scValToNative(createRes.returnValue!) as bigint | number);

    const fundRes = await submitSorobanTx(
      server,
      client,
      escrowContract.call("fund", nativeToScVal(createdEscrowId, { type: "u64" })),
    );
    txHashes.push(fundRes.hash);

    const escrowBal = BigInt(
      (await readContractView(
        server,
        client,
        xlmTokenId,
        "balance",
        new Address(escrowId).toScVal(),
      )) as bigint | number,
    );
    expect(escrowBal).toBe(1000n);

    // Error / revert case: freelancer cannot release a milestone
    await expect(
      submitSorobanTx(
        server,
        freelancer,
        escrowContract.call(
          "release_milestone",
          nativeToScVal(createdEscrowId, { type: "u64" }),
          nativeToScVal(0, { type: "u32" }),
        ),
      ),
    ).rejects.toThrow();
  }, 60_000);

  it("releases milestone 0, resolves dispute on milestone 1, and submits reputation", async () => {
    const escrowContract = new Contract(escrowId);
    const disputeContract = new Contract(disputeId);
    const reputationContract = new Contract(reputationId);

    const freelancerBefore = BigInt(
      (await readContractView(
        server,
        freelancer,
        xlmTokenId,
        "balance",
        new Address(freelancer.publicKey()).toScVal(),
      )) as bigint | number,
    );

    const releaseRes = await submitSorobanTx(
      server,
      client,
      escrowContract.call(
        "release_milestone",
        nativeToScVal(createdEscrowId, { type: "u64" }),
        nativeToScVal(0, { type: "u32" }),
      ),
    );
    txHashes.push(releaseRes.hash);

    const openDisputeRes = await submitSorobanTx(
      server,
      client,
      escrowContract.call(
        "open_dispute",
        nativeToScVal(createdEscrowId, { type: "u64" }),
        new Address(client.publicKey()).toScVal(),
      ),
    );
    txHashes.push(openDisputeRes.hash);

    const raiseRes = await submitSorobanTx(
      server,
      client,
      disputeContract.call(
        "raise",
        nativeToScVal(createdEscrowId, { type: "u64" }),
        new Address(escrowId).toScVal(),
        new Address(client.publicKey()).toScVal(),
        nativeToScVal("Milestone 2 incomplete", { type: "string" }),
      ),
    );
    txHashes.push(raiseRes.hash);
    createdDisputeId = BigInt(scValToNative(raiseRes.returnValue!) as bigint | number);

    const approveRes = await submitSorobanTx(
      server,
      arbitrator,
      disputeContract.call(
        "approve",
        nativeToScVal(createdDisputeId, { type: "u64" }),
        new Address(arbitrator.publicKey()).toScVal(),
        nativeToScVal(disputeClientShare, { type: "i128" }),
        nativeToScVal(disputeFreelancerShare, { type: "i128" }),
      ),
    );
    txHashes.push(approveRes.hash);

    const arbitrateRes = await submitSorobanTx(
      server,
      arbitrator,
      disputeContract.call(
        "arbitrate",
        nativeToScVal(createdDisputeId, { type: "u64" }),
        new Address(escrowId).toScVal(),
      ),
    );
    txHashes.push(arbitrateRes.hash);

    const escrowFinalBal = BigInt(
      (await readContractView(
        server,
        client,
        xlmTokenId,
        "balance",
        new Address(escrowId).toScVal(),
      )) as bigint | number,
    );
    const freelancerFinal = BigInt(
      (await readContractView(
        server,
        freelancer,
        xlmTokenId,
        "balance",
        new Address(freelancer.publicKey()).toScVal(),
      )) as bigint | number,
    );

    expect(escrowFinalBal).toBe(0n);
    expect(freelancerFinal - freelancerBefore).toBe(milestone1Amount + disputeFreelancerShare);

    const rateRes = await submitSorobanTx(
      server,
      client,
      reputationContract.call(
        "submit",
        new Address(client.publicKey()).toScVal(),
        new Address(freelancer.publicKey()).toScVal(),
        nativeToScVal(createdEscrowId, { type: "u64" }),
        nativeToScVal(5, { type: "u32" }),
      ),
    );
    txHashes.push(rateRes.hash);

    const aggregate = (await readContractView(
      server,
      client,
      reputationId,
      "get_aggregate",
      new Address(freelancer.publicKey()).toScVal(),
    )) as { total_score: bigint; count: bigint };
    expect(BigInt(aggregate.total_score)).toBe(5n);
    expect(BigInt(aggregate.count)).toBe(1n);
  }, 90_000);

  it("synchronizes real RPC contract events into backend indexer store matching on-chain state", async () => {
    const jobRow: Record<string, unknown> = {
      id: "e2e-job-1",
      escrowId: createdEscrowId,
      clientAddress: client.publicKey(),
      freelancerAddress: freelancer.publicKey(),
      status: "OPEN",
      totalAmount: 1000n,
      milestones: [
        { id: "m0", index: 0, amount: 400n, released: false, releasedAmount: 0n },
        { id: "m1", index: 1, amount: 600n, released: false, releasedAmount: 0n },
      ],
    };
    const disputeRows: Record<string, unknown>[] = [];
    const ratingRows: Record<string, unknown>[] = [];

    const store: IndexerStore = {
      job: {
        findUnique: async () => jobRow as never,
        update: async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(jobRow, data);
          return jobRow as never;
        },
        updateMany: async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(jobRow, data);
          return { count: 1 } as never;
        },
      },
      milestone: {
        update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const ms = (jobRow.milestones as Array<Record<string, unknown>>).find((m) => m.id === where.id);
          if (ms) Object.assign(ms, data);
          return ms as never;
        },
        updateMany: async ({ where, data }: { where: { index?: number }; data: Record<string, unknown> }) => {
          const ms = (jobRow.milestones as Array<Record<string, unknown>>).find(
            (m) => where.index === undefined || m.index === where.index,
          );
          if (ms) Object.assign(ms, data);
          return { count: ms ? 1 : 0 } as never;
        },
      },
      dispute: {
        updateMany: async () => ({ count: 1 }),
        upsert: async ({ create, update }: { create: Record<string, unknown>; update: Record<string, unknown> }) => {
          if (disputeRows.length === 0) {
            disputeRows.push({ ...create });
          } else {
            Object.assign(disputeRows[0], update);
          }
          return disputeRows[0];
        },
      },
      user: {
        upsert: async () => ({ id: "u1", address: freelancer.publicKey() }) as never,
        update: async () => ({}) as never,
      },
      rating: {
        upsert: async ({ create }: { create: Record<string, unknown> }) => {
          ratingRows.push(create);
          return create as never;
        },
      },
    };

    let ledger = startLedger;
    const cursor: CursorStore = {
      get: async () => ledger,
      set: async (next) => {
        ledger = next;
      },
    };

    const source: SorobanEventSource = {
      getEvents: async (req) => server.getEvents(req as never) as never,
      getLatestLedger: async () => (await server.getLatestLedger()).sequence,
    };

    await processContractEvents(source, cursor, [escrowId, disputeId, reputationId], store);

    expect(jobRow.status).toBe("RESOLVED");
    expect((jobRow.milestones as Array<Record<string, unknown>>)[0].released).toBe(true);
    expect(disputeRows.length).toBeGreaterThanOrEqual(1);
    expect(ratingRows.length).toBeGreaterThanOrEqual(1);
    expect(txHashes.length).toBeGreaterThanOrEqual(6);
  }, 30_000);
});
