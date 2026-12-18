import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { MilestoneArg } from "./types";

export const scAddress = (address: string): xdr.ScVal =>
  Address.fromString(address).toScVal();

export const scU32 = (n: number): xdr.ScVal =>
  nativeToScVal(n, { type: "u32" });

export const scU64 = (n: number | bigint): xdr.ScVal =>
  nativeToScVal(n, { type: "u64" });

/** Inclusive bounds of a signed 128-bit integer. */
export const I128_MIN = -(2n ** 127n);
export const I128_MAX = 2n ** 127n - 1n;

/**
 * Encode a signed 128-bit integer from exact base units.
 *
 * Monetary values must be supplied as `bigint` (or a decimal string of base units);
 * JS `number` inputs are rejected because they cannot represent values above 2^53
 * or fractional base units without silent precision loss.
 */
export const scI128 = (n: bigint | string): xdr.ScVal => {
  let value: bigint;
  if (typeof n === "bigint") {
    value = n;
  } else if (typeof n === "string") {
    const trimmed = n.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) {
      throw new RangeError(
        `Invalid i128 base-unit string "${n}": expected an integer without decimals or exponent notation`,
      );
    }
    value = BigInt(trimmed);
  } else {
    throw new TypeError(
      "scI128 requires a bigint (or integer string) of base units; JS number monetary values are not allowed",
    );
  }

  if (value < I128_MIN || value > I128_MAX) {
    throw new RangeError(
      `i128 value ${value.toString()} is out of bounds [${I128_MIN.toString()}, ${I128_MAX.toString()}]`,
    );
  }

  return nativeToScVal(value, { type: "i128" });
};

export const scString = (value: string): xdr.ScVal =>
  nativeToScVal(value, { type: "string" });

export const scSymbol = (name: string): xdr.ScVal =>
  nativeToScVal(name, { type: "symbol" });

export const scBool = (val: boolean): xdr.ScVal =>
  nativeToScVal(val, { type: "bool" });

/** Encode an array of Stellar addresses as `Vec<Address>`. */
export const scAddressVec = (addresses: readonly string[]): xdr.ScVal =>
  xdr.ScVal.scvVec(addresses.map(scAddress));

/**
 * Encode a 32-byte WASM hash (`BytesN<32>`) from a 64-char hex string
 * (optionally `0x`-prefixed) or a 32-byte `Uint8Array`.
 */
export function scBytesN32(hash: string | Uint8Array): xdr.ScVal {
  let bytes: Uint8Array;
  if (typeof hash === "string") {
    const hex = hash.startsWith("0x") || hash.startsWith("0X") ? hash.slice(2) : hash;
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
      throw new RangeError(
        `Invalid BytesN<32> hex string: expected 64 hex characters, got length ${hex.length}`,
      );
    }
    bytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++) {
      bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
  } else if (hash instanceof Uint8Array) {
    if (hash.length !== 32) {
      throw new RangeError(`Invalid BytesN<32> length: expected 32 bytes, got ${hash.length}`);
    }
    bytes = hash;
  } else {
    throw new TypeError("scBytesN32 requires a 64-char hex string or 32-byte Uint8Array");
  }
  return xdr.ScVal.scvBytes(bytes as unknown as Parameters<typeof xdr.ScVal.scvBytes>[0]);
}

/**
 * Encode one milestone as the contract's `Milestone` struct.
 *
 * Map entries are emitted in ascending key order (amount, deadline, released, released_amount)
 * to strictly adhere to the Soroban runtime canonical struct serialization.
 */
export function milestoneToScVal(m: MilestoneArg): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("amount"),
      val: scI128(m.amount),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("deadline"),
      val: scU64(m.deadline),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("released"),
      val: xdr.ScVal.scvBool(m.released ?? false),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("released_amount"),
      val: scI128(m.releasedAmount ?? 0n),
    }),
  ]);
}

/** Encode a list of milestones as the contract's `Vec<Milestone>`. */
export function milestonesToScVal(milestones: MilestoneArg[]): xdr.ScVal {
  return xdr.ScVal.scvVec(milestones.map(milestoneToScVal));
}
