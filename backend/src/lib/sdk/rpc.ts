import {
  Account,
  BASE_FEE,
  Contract,
  SorobanRpc,
  TransactionBuilder,
  type Transaction,
  type xdr,
} from "@stellar/stellar-sdk";
import type { ContractInvocation } from "./client";
import {
  DISPUTE_ERROR_MESSAGES,
  ESCROW_ERROR_MESSAGES,
  REPUTATION_ERROR_MESSAGES,
  friendlyContractError,
  parseContractErrorCode,
} from "./errors";
import type { ContractType } from "./types";

/** Default secret-less source account for read-only Soroban simulations. */
export const DEFAULT_SIMULATION_SOURCE =
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

declare function setTimeout(callback: () => void, ms: number): unknown;

export interface SorobanClientConfig {
  rpcUrl: string;
  networkPassphrase: string;
  allowHttp?: boolean;
  simulationSource?: string;
}

export type SignTransactionFn = (
  transactionXdr: string,
  options: { networkPassphrase: string },
) => Promise<string>;

export interface SimulateCallOptions {
  networkPassphrase: string;
  sourceAddress?: string;
  fee?: string;
  contractType?: ContractType;
}

export interface SimulateCallResult<T = xdr.ScVal | undefined> {
  transaction: Transaction;
  simulation: SorobanRpc.Api.SimulateTransactionSuccessResponse;
  retval: xdr.ScVal | undefined;
  result: T;
}

export interface InvokeAndSubmitOptions {
  networkPassphrase: string;
  sourceAddress: string;
  signTransaction: SignTransactionFn;
  fee?: string;
  timeoutSeconds?: number;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
  contractType?: ContractType;
}

export type TransactionFinalStatus = "SUCCESS" | "FAILED";

export interface SubmitResult<T = xdr.ScVal | undefined> {
  hash: string;
  status: TransactionFinalStatus;
  ledger?: number;
  returnValue?: xdr.ScVal;
  result?: T;
  raw: SorobanRpc.Api.GetTransactionResponse;
}

function messagesForContract(contractType?: ContractType): Readonly<Record<number, string>> {
  switch (contractType) {
    case "dispute":
      return DISPUTE_ERROR_MESSAGES;
    case "reputation":
      return REPUTATION_ERROR_MESSAGES;
    case "escrow":
    default:
      return ESCROW_ERROR_MESSAGES;
  }
}

export class SdkSimulationError extends Error {
  public readonly code: number | null;
  public readonly contractType?: ContractType;
  public readonly friendlyMessage: string;
  public readonly rawError: string;

  constructor(rawError: string, contractType?: ContractType) {
    const code = parseContractErrorCode(rawError);
    const friendlyMessage = friendlyContractError(rawError, messagesForContract(contractType));
    super(friendlyMessage);
    this.name = "SdkSimulationError";
    this.code = code;
    this.contractType = contractType;
    this.friendlyMessage = friendlyMessage;
    this.rawError = rawError;
  }
}

export class SdkSubmissionError extends Error {
  public readonly status: string;
  public readonly hash?: string;

  constructor(message: string, status: string, hash?: string) {
    super(message);
    this.name = "SdkSubmissionError";
    this.status = status;
    this.hash = hash;
  }
}

export class SdkTransactionFailedError extends Error {
  public readonly hash: string;
  public readonly status: string;

  constructor(hash: string, status = "FAILED", message = `Transaction ${hash} failed`) {
    super(message);
    this.name = "SdkTransactionFailedError";
    this.hash = hash;
    this.status = status;
  }
}

export class SdkTransactionTimeoutError extends Error {
  public readonly hash: string;

  constructor(hash: string, attempts: number) {
    super(`Transaction ${hash} did not confirm after ${attempts} polling attempts`);
    this.name = "SdkTransactionTimeoutError";
    this.hash = hash;
  }
}

/** Create a `SorobanRpc.Server` instance from SDK config. */
export function createRpcServer(config: SorobanClientConfig): SorobanRpc.Server {
  const allowHttp = config.allowHttp ?? config.rpcUrl.startsWith("http://");
  return new SorobanRpc.Server(config.rpcUrl, { allowHttp });
}

/**
 * Build and simulate a contract invocation (used for both read-only views and
 * pre-flight checks). Optionally parses the return ScVal via `parser`.
 */
export async function simulateContractCall<T = xdr.ScVal | undefined>(
  server: SorobanRpc.Server,
  invocation: ContractInvocation,
  options: SimulateCallOptions,
  parser?: (retval: xdr.ScVal) => T,
): Promise<SimulateCallResult<T>> {
  const sourceAddress = options.sourceAddress ?? DEFAULT_SIMULATION_SOURCE;
  const account = new Account(sourceAddress, "0");
  const contract = new Contract(invocation.contractId);

  const tx = new TransactionBuilder(account, {
    fee: options.fee ?? BASE_FEE,
    networkPassphrase: options.networkPassphrase,
  })
    .addOperation(contract.call(invocation.method, ...invocation.args))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (SorobanRpc.Api.isSimulationError(sim)) {
    throw new SdkSimulationError(sim.error, options.contractType);
  }
  if (!SorobanRpc.Api.isSimulationSuccess(sim)) {
    throw new SdkSimulationError("Unexpected simulation response", options.contractType);
  }

  const retval = sim.result?.retval;
  const result = (retval && parser ? parser(retval) : retval) as T;
  return { transaction: tx, simulation: sim, retval, result };
}

/**
 * Poll `server.getTransaction(hash)` until the transaction succeeds, fails, or
 * exceeds `maxPollAttempts`.
 */
export async function pollTransaction(
  server: SorobanRpc.Server,
  hash: string,
  options: { pollIntervalMs?: number; maxPollAttempts?: number } = {},
): Promise<SorobanRpc.Api.GetTransactionResponse> {
  const pollIntervalMs = options.pollIntervalMs ?? 1500;
  const maxPollAttempts = options.maxPollAttempts ?? 30;

  for (let attempt = 1; attempt <= maxPollAttempts; attempt++) {
    const res = await server.getTransaction(hash);
    if (res.status === SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
      return res;
    }
    if (res.status === SorobanRpc.Api.GetTransactionStatus.FAILED) {
      throw new SdkTransactionFailedError(hash, res.status);
    }
    if (attempt < maxPollAttempts) {
      await new Promise<void>((resolve) => setTimeout(() => resolve(), pollIntervalMs));
    }
  }

  throw new SdkTransactionTimeoutError(hash, maxPollAttempts);
}

/**
 * Full Soroban write lifecycle: load source account -> build -> simulate ->
 * assemble footprint/fee -> sign with wallet/keypair -> submit -> poll until confirmed.
 */
export async function invokeAndSubmit<T = xdr.ScVal | undefined>(
  server: SorobanRpc.Server,
  invocation: ContractInvocation,
  options: InvokeAndSubmitOptions,
  parser?: (retval: xdr.ScVal) => T,
): Promise<SubmitResult<T>> {
  const account = await server.getAccount(options.sourceAddress);
  const contract = new Contract(invocation.contractId);

  const tx = new TransactionBuilder(account, {
    fee: options.fee ?? BASE_FEE,
    networkPassphrase: options.networkPassphrase,
  })
    .addOperation(contract.call(invocation.method, ...invocation.args))
    .setTimeout(options.timeoutSeconds ?? 30)
    .build();

  const sim = await server.simulateTransaction(tx);
  if (SorobanRpc.Api.isSimulationError(sim)) {
    throw new SdkSimulationError(sim.error, options.contractType);
  }
  if (!SorobanRpc.Api.isSimulationSuccess(sim)) {
    throw new SdkSimulationError("Unexpected simulation response", options.contractType);
  }

  const assembled = SorobanRpc.assembleTransaction(tx, sim).build();
  const signedXdr = await options.signTransaction(assembled.toXDR(), {
    networkPassphrase: options.networkPassphrase,
  });
  const signedTx = TransactionBuilder.fromXDR(signedXdr, options.networkPassphrase);

  const sendResp = await server.sendTransaction(signedTx);
  if (sendResp.status === "ERROR" || sendResp.status === "TRY_AGAIN_LATER") {
    throw new SdkSubmissionError(
      `Transaction submission rejected with status ${sendResp.status}`,
      sendResp.status,
      sendResp.hash,
    );
  }

  const finalResp = await pollTransaction(server, sendResp.hash, {
    pollIntervalMs: options.pollIntervalMs,
    maxPollAttempts: options.maxPollAttempts,
  });

  const returnValue =
    "returnValue" in finalResp ? (finalResp.returnValue as xdr.ScVal | undefined) : undefined;
  const result = (returnValue && parser ? parser(returnValue) : returnValue) as T;

  return {
    hash: sendResp.hash,
    status: "SUCCESS",
    ledger: "ledger" in finalResp ? finalResp.ledger : undefined,
    returnValue,
    result,
    raw: finalResp,
  };
}
