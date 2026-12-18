import { scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  DisputeStatus,
  EscrowStatus,
  type DisputeData,
  type EscrowData,
  type Milestone,
  type PendingContractChange,
  type Rating,
  type ReputationAggregate,
} from "./types";

function unwrapNative(val: xdr.ScVal): unknown {
  return scValToNative(val);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected ${label} struct, got ${typeof value}`);
  }
  return value as Record<string, unknown>;
}

function toBigIntValue(value: unknown, field: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  throw new Error(`Expected integer for ${field}, got ${String(value)}`);
}

function toNumberValue(value: unknown, field: string): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "bigint") {
    const num = Number(value);
    if (Number.isSafeInteger(num)) return num;
  }
  throw new Error(`Expected safe integer for ${field}, got ${String(value)}`);
}

function toStringValue(value: unknown, field: string): string {
  if (typeof value === "string") return value;
  throw new Error(`Expected string for ${field}, got ${typeof value}`);
}

function toBoolValue(value: unknown, field: string): boolean {
  if (typeof value === "boolean") return value;
  throw new Error(`Expected boolean for ${field}, got ${typeof value}`);
}

function normalizeEnumName(value: unknown, label: string): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0 && typeof value[0] === "string") {
    return value[0];
  }
  if (value && typeof value === "object" && "tag" in value) {
    return String((value as { tag: unknown }).tag);
  }
  throw new Error(`Expected enum variant for ${label}, got ${String(value)}`);
}

export function parseBool(val: xdr.ScVal): boolean {
  return toBoolValue(unwrapNative(val), "bool");
}

export function parseU32(val: xdr.ScVal): number {
  return toNumberValue(unwrapNative(val), "u32");
}

export function parseU64(val: xdr.ScVal): bigint {
  return toBigIntValue(unwrapNative(val), "u64");
}

export function parseI128(val: xdr.ScVal): bigint {
  return toBigIntValue(unwrapNative(val), "i128");
}

export function parseAddress(val: xdr.ScVal): string {
  return toStringValue(unwrapNative(val), "Address");
}

export function parseAddressVec(val: xdr.ScVal): string[] {
  const native = unwrapNative(val);
  if (!Array.isArray(native)) {
    throw new Error(`Expected Vec<Address>, got ${typeof native}`);
  }
  return native.map((entry, idx) => toStringValue(entry, `addresses[${idx}]`));
}

export function parseMilestone(raw: unknown): Milestone {
  const rec = asRecord(raw, "Milestone");
  return {
    amount: toBigIntValue(rec.amount, "Milestone.amount"),
    released: toBoolValue(rec.released, "Milestone.released"),
    releasedAmount: toBigIntValue(rec.released_amount, "Milestone.released_amount"),
    deadline: toBigIntValue(rec.deadline, "Milestone.deadline"),
  };
}

export function parseEscrowData(val: xdr.ScVal): EscrowData {
  const rec = asRecord(unwrapNative(val), "EscrowData");
  const statusStr = normalizeEnumName(rec.status, "EscrowStatus");
  if (!Object.values(EscrowStatus).includes(statusStr as EscrowStatus)) {
    throw new Error(`Unknown EscrowStatus variant: ${statusStr}`);
  }
  if (!Array.isArray(rec.milestones)) {
    throw new Error("Expected EscrowData.milestones to be an array");
  }
  return {
    client: toStringValue(rec.client, "EscrowData.client"),
    freelancer: toStringValue(rec.freelancer, "EscrowData.freelancer"),
    token: toStringValue(rec.token, "EscrowData.token"),
    totalAmount: toBigIntValue(rec.total_amount, "EscrowData.total_amount"),
    milestones: rec.milestones.map(parseMilestone),
    status: statusStr as EscrowStatus,
    createdAt: toBigIntValue(rec.created_at, "EscrowData.created_at"),
    expiry: toBigIntValue(rec.expiry, "EscrowData.expiry"),
  };
}

export function parseDisputeData(val: xdr.ScVal): DisputeData {
  const rec = asRecord(unwrapNative(val), "DisputeData");
  const statusStr = normalizeEnumName(rec.status, "DisputeStatus");
  if (!Object.values(DisputeStatus).includes(statusStr as DisputeStatus)) {
    throw new Error(`Unknown DisputeStatus variant: ${statusStr}`);
  }
  return {
    escrowId: toBigIntValue(rec.escrow_id, "DisputeData.escrow_id"),
    escrowContract: toStringValue(rec.escrow_contract, "DisputeData.escrow_contract"),
    raisedBy: toStringValue(rec.raised_by, "DisputeData.raised_by"),
    reason: toStringValue(rec.reason, "DisputeData.reason"),
    status: statusStr as DisputeStatus,
    raisedAt: toBigIntValue(rec.raised_at, "DisputeData.raised_at"),
    clientShare: toBigIntValue(rec.client_share, "DisputeData.client_share"),
    freelancerShare: toBigIntValue(rec.freelancer_share, "DisputeData.freelancer_share"),
  };
}

export function parseRating(val: xdr.ScVal): Rating {
  const rec = asRecord(unwrapNative(val), "Rating");
  return {
    rater: toStringValue(rec.rater, "Rating.rater"),
    ratee: toStringValue(rec.ratee, "Rating.ratee"),
    escrowId: toBigIntValue(rec.escrow_id, "Rating.escrow_id"),
    score: toNumberValue(rec.score, "Rating.score"),
    submittedAt: toBigIntValue(rec.submitted_at, "Rating.submitted_at"),
  };
}

export function parseReputationAggregate(val: xdr.ScVal): ReputationAggregate {
  const rec = asRecord(unwrapNative(val), "Aggregate");
  return {
    totalScore: toBigIntValue(rec.total_score, "Aggregate.total_score"),
    weight: toBigIntValue(rec.weight, "Aggregate.weight"),
    count: toBigIntValue(rec.count, "Aggregate.count"),
  };
}

export function parsePendingContractChange(val: xdr.ScVal): PendingContractChange | null {
  if (val.switch() === xdr.ScValType.scvVoid()) {
    return null;
  }
  const native = unwrapNative(val);
  if (native === null || native === undefined) {
    return null;
  }
  const rec = asRecord(native, "PendingContractChange");
  return {
    newContract: toStringValue(rec.new_contract, "PendingContractChange.new_contract"),
    effectiveAt: toBigIntValue(rec.effective_at, "PendingContractChange.effective_at"),
  };
}
