import type { xdr } from "@stellar/stellar-sdk";
import {
  buildActiveDisputeCountArgs,
  buildApproveArgs,
  buildArbitrateArgs,
  buildArbitratorArg,
  buildCancelArgs,
  buildClaimStalledDisputeArgs,
  buildCreateArgs,
  buildDisputeForArgs,
  buildDisputeIdArg,
  buildDisputeInitArgs,
  buildEscrowIdArg,
  buildEscrowInitArgs,
  buildForfeitDisputeBondArgs,
  buildFundArgs,
  buildGetAggregateArgs,
  buildGetRatingArgs,
  buildOpenDisputeArgs,
  buildRaiseArgs,
  buildReclaimArgs,
  buildReclaimDisputeArgs,
  buildReclaimMilestoneArgs,
  buildReleaseMilestoneArgs,
  buildReleasePartialArgs,
  buildReputationInitArgs,
  buildReputationSubmitArgs,
  buildResolveArgs,
  buildSetCodeArgs,
  buildSetDisputeBondArgs,
  buildSetDisputeContractArgs,
  buildSetDisputeTimeoutArgs,
  buildSetEscrowContractArgs,
  buildSetMaxActiveDisputesArgs,
  buildSetPanelArgs,
  buildSetThresholdArgs,
  buildUpdateMilestonesArgs,
  buildValidateResolutionSplitArgs,
} from "./builders";
import {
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
} from "./parsers";
import {
  createRpcServer,
  invokeAndSubmit,
  simulateContractCall,
  type SignTransactionFn,
  type SorobanClientConfig,
  type SubmitResult,
} from "./rpc";
import type {
  ContractType,
  CreateArgsInput,
  DisputeData,
  EscrowData,
  PendingContractChange,
  Rating,
  ReputationAggregate,
  UpdateMilestonesArgsInput,
} from "./types";

export interface ContractInvocation {
  contractId: string;
  method: string;
  args: xdr.ScVal[];
}

export interface ClientSubmitOptions {
  sourceAddress: string;
  signTransaction: SignTransactionFn;
  fee?: string;
  timeoutSeconds?: number;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
}

abstract class BaseContractClient {
  constructor(
    public readonly contractId: string,
    protected readonly contractType: ContractType,
    public readonly rpcConfig?: SorobanClientConfig,
  ) {}

  protected requireRpc(): SorobanClientConfig {
    if (!this.rpcConfig) {
      throw new Error(
        `${this.constructor.name} requires SorobanClientConfig to execute RPC calls`,
      );
    }
    return this.rpcConfig;
  }

  async simulateInvocation<T = xdr.ScVal | undefined>(
    invocation: ContractInvocation,
    parser?: (retval: xdr.ScVal) => T,
    sourceAddress?: string,
  ): Promise<T> {
    const cfg = this.requireRpc();
    const server = createRpcServer(cfg);
    const res = await simulateContractCall(
      server,
      invocation,
      {
        networkPassphrase: cfg.networkPassphrase,
        sourceAddress: sourceAddress ?? cfg.simulationSource,
        contractType: this.contractType,
      },
      parser,
    );
    return res.result;
  }

  async submitInvocation<T = xdr.ScVal | undefined>(
    invocation: ContractInvocation,
    options: ClientSubmitOptions,
    parser?: (retval: xdr.ScVal) => T,
  ): Promise<SubmitResult<T>> {
    const cfg = this.requireRpc();
    const server = createRpcServer(cfg);
    return invokeAndSubmit(
      server,
      invocation,
      {
        ...options,
        networkPassphrase: cfg.networkPassphrase,
        contractType: this.contractType,
      },
      parser,
    );
  }
}

export class EscrowClient extends BaseContractClient {
  constructor(contractId: string, rpcConfig?: SorobanClientConfig) {
    super(contractId, "escrow", rpcConfig);
  }

  // -------------------------------------------------------------------------
  // State-changing user entrypoints
  // -------------------------------------------------------------------------

  create(input: CreateArgsInput): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "create",
      args: buildCreateArgs(input),
    };
  }

  fund(escrowId: number | bigint): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "fund",
      args: buildFundArgs(escrowId),
    };
  }

  releaseMilestone(escrowId: number | bigint, milestoneIndex: number): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "release_milestone",
      args: buildReleaseMilestoneArgs(escrowId, milestoneIndex),
    };
  }

  releasePartial(
    escrowId: number | bigint,
    milestoneIndex: number,
    amount: bigint | string,
    decimals = 7,
  ): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "release_partial",
      args: buildReleasePartialArgs(escrowId, milestoneIndex, amount, decimals),
    };
  }

  reclaimExpired(escrowId: number | bigint): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "reclaim_expired",
      args: buildReclaimArgs(escrowId),
    };
  }

  reclaimAfterDisputeTimeout(escrowId: number | bigint): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "reclaim_after_dispute_timeout",
      args: buildReclaimDisputeArgs(escrowId),
    };
  }

  reclaimMilestone(escrowId: number | bigint, milestoneIndex: number): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "reclaim_milestone",
      args: buildReclaimMilestoneArgs(escrowId, milestoneIndex),
    };
  }

  cancel(escrowId: number | bigint): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "cancel",
      args: buildCancelArgs(escrowId),
    };
  }

  openDispute(escrowId: number | bigint, initiator: string): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "open_dispute",
      args: buildOpenDisputeArgs(escrowId, initiator),
    };
  }

  resolve(
    escrowId: number | bigint,
    clientShare: bigint | string,
    freelancerShare: bigint | string,
    decimals = 7,
  ): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "resolve",
      args: buildResolveArgs(escrowId, clientShare, freelancerShare, decimals),
    };
  }

  claimStalledDispute(escrowId: number | bigint): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "claim_stalled_dispute",
      args: buildClaimStalledDisputeArgs(escrowId),
    };
  }

  updateMilestones(input: UpdateMilestonesArgsInput): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "update_milestones",
      args: buildUpdateMilestonesArgs(input),
    };
  }

  // -------------------------------------------------------------------------
  // Admin / configuration entrypoints
  // -------------------------------------------------------------------------

  init(admin: string, disputeContract: string): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "init",
      args: buildEscrowInitArgs(admin, disputeContract),
    };
  }

  setDisputeTimeout(timeoutSeconds: number | bigint): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "set_dispute_timeout",
      args: buildSetDisputeTimeoutArgs(timeoutSeconds),
    };
  }

  setDisputeBond(bondAmount: bigint | string, decimals = 7): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "set_dispute_bond",
      args: buildSetDisputeBondArgs(bondAmount, decimals),
    };
  }

  setMaxActiveDisputes(limit: number): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "set_max_active_disputes",
      args: buildSetMaxActiveDisputesArgs(limit),
    };
  }

  forfeitDisputeBond(escrowId: number | bigint, recipient: string): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "forfeit_dispute_bond",
      args: buildForfeitDisputeBondArgs(escrowId, recipient),
    };
  }

  setDisputeContract(disputeContract: string): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "set_dispute_contract",
      args: buildSetDisputeContractArgs(disputeContract),
    };
  }

  applyDisputeContract(): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "apply_dispute_contract",
      args: [],
    };
  }

  cancelDisputeContractChange(): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "cancel_dispute_contract_change",
      args: [],
    };
  }

  setCode(newWasmHash: string | Uint8Array): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "set_code",
      args: buildSetCodeArgs(newWasmHash),
    };
  }

  pause(): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "pause",
      args: [],
    };
  }

  unpause(): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "unpause",
      args: [],
    };
  }

  // -------------------------------------------------------------------------
  // Read-only view invocation builders
  // -------------------------------------------------------------------------

  isPaused(): ContractInvocation {
    return { contractId: this.contractId, method: "is_paused", args: [] };
  }

  get(escrowId: number | bigint): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "get",
      args: buildEscrowIdArg(escrowId),
    };
  }

  disputeDeadline(escrowId: number | bigint): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "dispute_deadline",
      args: buildEscrowIdArg(escrowId),
    };
  }

  getAdmin(): ContractInvocation {
    return { contractId: this.contractId, method: "get_admin", args: [] };
  }

  disputeContract(): ContractInvocation {
    return { contractId: this.contractId, method: "dispute_contract", args: [] };
  }

  pendingDisputeContract(): ContractInvocation {
    return { contractId: this.contractId, method: "pending_dispute_contract", args: [] };
  }

  disputeTimeoutSeconds(): ContractInvocation {
    return { contractId: this.contractId, method: "dispute_timeout_seconds", args: [] };
  }

  disputeBond(): ContractInvocation {
    return { contractId: this.contractId, method: "dispute_bond", args: [] };
  }

  maxActiveDisputes(): ContractInvocation {
    return { contractId: this.contractId, method: "max_active_disputes", args: [] };
  }

  activeDisputeCount(address: string): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "active_dispute_count",
      args: buildActiveDisputeCountArgs(address),
    };
  }

  getDisputeBond(escrowId: number | bigint): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "get_dispute_bond",
      args: buildEscrowIdArg(escrowId),
    };
  }

  validateResolutionSplit(
    remaining: bigint | string,
    clientShare: bigint | string,
    freelancerShare: bigint | string,
    decimals = 7,
  ): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "validate_resolution_split",
      args: buildValidateResolutionSplitArgs(remaining, clientShare, freelancerShare, decimals),
    };
  }

  // -------------------------------------------------------------------------
  // High-level RPC view helpers (require SorobanClientConfig)
  // -------------------------------------------------------------------------

  fetchEscrow(escrowId: number | bigint): Promise<EscrowData> {
    return this.simulateInvocation(this.get(escrowId), parseEscrowData);
  }

  fetchIsPaused(): Promise<boolean> {
    return this.simulateInvocation(this.isPaused(), parseBool);
  }

  fetchDisputeDeadline(escrowId: number | bigint): Promise<bigint> {
    return this.simulateInvocation(this.disputeDeadline(escrowId), parseU64);
  }

  fetchAdmin(): Promise<string> {
    return this.simulateInvocation(this.getAdmin(), parseAddress);
  }

  fetchDisputeContract(): Promise<string> {
    return this.simulateInvocation(this.disputeContract(), parseAddress);
  }

  fetchPendingDisputeContract(): Promise<PendingContractChange | null> {
    return this.simulateInvocation(this.pendingDisputeContract(), parsePendingContractChange);
  }

  fetchDisputeTimeoutSeconds(): Promise<bigint> {
    return this.simulateInvocation(this.disputeTimeoutSeconds(), parseU64);
  }

  fetchDisputeBond(): Promise<bigint> {
    return this.simulateInvocation(this.disputeBond(), parseI128);
  }

  fetchMaxActiveDisputes(): Promise<number> {
    return this.simulateInvocation(this.maxActiveDisputes(), parseU32);
  }

  fetchActiveDisputeCount(address: string): Promise<number> {
    return this.simulateInvocation(this.activeDisputeCount(address), parseU32);
  }

  fetchEscrowDisputeBond(escrowId: number | bigint): Promise<bigint> {
    return this.simulateInvocation(this.getDisputeBond(escrowId), parseI128);
  }
}

export class DisputeClient extends BaseContractClient {
  constructor(contractId: string, rpcConfig?: SorobanClientConfig) {
    super(contractId, "dispute", rpcConfig);
  }

  // -------------------------------------------------------------------------
  // State-changing entrypoints
  // -------------------------------------------------------------------------

  raise(
    escrowId: number | bigint,
    escrowContract: string,
    raisedBy: string,
    reason: string,
  ): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "raise",
      args: buildRaiseArgs(escrowId, escrowContract, raisedBy, reason),
    };
  }

  approve(
    disputeId: number | bigint,
    arbitrator: string,
    clientShareBaseUnits: bigint | string,
    freelancerShareBaseUnits: bigint | string,
    decimals = 7,
  ): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "approve",
      args: buildApproveArgs(
        disputeId,
        arbitrator,
        clientShareBaseUnits,
        freelancerShareBaseUnits,
        decimals,
      ),
    };
  }

  arbitrate(
    disputeId: number | bigint,
    clientShareBaseUnits: bigint | string,
    freelancerShareBaseUnits: bigint | string,
    decimals = 7,
  ): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "arbitrate",
      args: buildArbitrateArgs(disputeId, clientShareBaseUnits, freelancerShareBaseUnits, decimals),
    };
  }

  // -------------------------------------------------------------------------
  // Admin / configuration entrypoints
  // -------------------------------------------------------------------------

  init(admin: string, arbitrators: readonly string[], threshold: number): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "init",
      args: buildDisputeInitArgs(admin, arbitrators, threshold),
    };
  }

  setPanel(arbitrators: readonly string[], threshold: number): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "set_panel",
      args: buildSetPanelArgs(arbitrators, threshold),
    };
  }

  addArbitrator(arbitrator: string): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "add_arbitrator",
      args: buildArbitratorArg(arbitrator),
    };
  }

  removeArbitrator(arbitrator: string): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "remove_arbitrator",
      args: buildArbitratorArg(arbitrator),
    };
  }

  setThreshold(threshold: number): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "set_threshold",
      args: buildSetThresholdArgs(threshold),
    };
  }

  setCode(newWasmHash: string | Uint8Array): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "set_code",
      args: buildSetCodeArgs(newWasmHash),
    };
  }

  pause(): ContractInvocation {
    return { contractId: this.contractId, method: "pause", args: [] };
  }

  unpause(): ContractInvocation {
    return { contractId: this.contractId, method: "unpause", args: [] };
  }

  // -------------------------------------------------------------------------
  // Read-only view invocation builders
  // -------------------------------------------------------------------------

  isPaused(): ContractInvocation {
    return { contractId: this.contractId, method: "is_paused", args: [] };
  }

  get(disputeId: number | bigint): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "get",
      args: buildDisputeIdArg(disputeId),
    };
  }

  disputeFor(escrowContract: string, escrowId: number | bigint): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "dispute_for",
      args: buildDisputeForArgs(escrowContract, escrowId),
    };
  }

  arbitrators(): ContractInvocation {
    return { contractId: this.contractId, method: "arbitrators", args: [] };
  }

  threshold(): ContractInvocation {
    return { contractId: this.contractId, method: "threshold", args: [] };
  }

  panelVersion(): ContractInvocation {
    return { contractId: this.contractId, method: "panel_version", args: [] };
  }

  getAdmin(): ContractInvocation {
    return { contractId: this.contractId, method: "get_admin", args: [] };
  }

  // -------------------------------------------------------------------------
  // High-level RPC view helpers (require SorobanClientConfig)
  // -------------------------------------------------------------------------

  fetchDispute(disputeId: number | bigint): Promise<DisputeData> {
    return this.simulateInvocation(this.get(disputeId), parseDisputeData);
  }

  fetchDisputeFor(escrowContract: string, escrowId: number | bigint): Promise<bigint> {
    return this.simulateInvocation(this.disputeFor(escrowContract, escrowId), parseU64);
  }

  fetchArbitrators(): Promise<string[]> {
    return this.simulateInvocation(this.arbitrators(), parseAddressVec);
  }

  fetchThreshold(): Promise<number> {
    return this.simulateInvocation(this.threshold(), parseU32);
  }

  fetchPanelVersion(): Promise<number> {
    return this.simulateInvocation(this.panelVersion(), parseU32);
  }

  fetchIsPaused(): Promise<boolean> {
    return this.simulateInvocation(this.isPaused(), parseBool);
  }

  fetchAdmin(): Promise<string> {
    return this.simulateInvocation(this.getAdmin(), parseAddress);
  }
}

export class ReputationClient extends BaseContractClient {
  constructor(contractId: string, rpcConfig?: SorobanClientConfig) {
    super(contractId, "reputation", rpcConfig);
  }

  // -------------------------------------------------------------------------
  // State-changing entrypoints
  // -------------------------------------------------------------------------

  submit(
    rater: string,
    ratee: string,
    escrowId: number | bigint,
    score: number,
  ): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "submit",
      args: buildReputationSubmitArgs(rater, ratee, escrowId, score),
    };
  }

  // -------------------------------------------------------------------------
  // Admin / configuration entrypoints
  // -------------------------------------------------------------------------

  init(admin: string, escrowContract: string): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "init",
      args: buildReputationInitArgs(admin, escrowContract),
    };
  }

  setEscrowContract(escrowContract: string): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "set_escrow_contract",
      args: buildSetEscrowContractArgs(escrowContract),
    };
  }

  applyEscrowContract(): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "apply_escrow_contract",
      args: [],
    };
  }

  cancelEscrowContractChange(): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "cancel_escrow_contract_change",
      args: [],
    };
  }

  setCode(newWasmHash: string | Uint8Array): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "set_code",
      args: buildSetCodeArgs(newWasmHash),
    };
  }

  // -------------------------------------------------------------------------
  // Read-only view invocation builders
  // -------------------------------------------------------------------------

  getAdmin(): ContractInvocation {
    return { contractId: this.contractId, method: "get_admin", args: [] };
  }

  escrowContract(): ContractInvocation {
    return { contractId: this.contractId, method: "escrow_contract", args: [] };
  }

  getAggregate(address: string): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "get_aggregate",
      args: buildGetAggregateArgs(address),
    };
  }

  getRating(rater: string, escrowId: number | bigint): ContractInvocation {
    return {
      contractId: this.contractId,
      method: "get_rating",
      args: buildGetRatingArgs(rater, escrowId),
    };
  }

  // -------------------------------------------------------------------------
  // High-level RPC view helpers (require SorobanClientConfig)
  // -------------------------------------------------------------------------

  fetchAdmin(): Promise<string> {
    return this.simulateInvocation(this.getAdmin(), parseAddress);
  }

  fetchEscrowContract(): Promise<string> {
    return this.simulateInvocation(this.escrowContract(), parseAddress);
  }

  fetchAggregate(address: string): Promise<ReputationAggregate> {
    return this.simulateInvocation(this.getAggregate(address), parseReputationAggregate);
  }

  fetchRating(rater: string, escrowId: number | bigint): Promise<Rating> {
    return this.simulateInvocation(this.getRating(rater, escrowId), parseRating);
  }
}
