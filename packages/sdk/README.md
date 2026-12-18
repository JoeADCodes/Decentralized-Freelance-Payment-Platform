# @stellar-freelance/sdk

Typed TypeScript SDK for Stellar Freelance Soroban contracts (`escrow`, `dispute`, and `reputation`).

## Features

- **Complete Contract Surface**: Synchronous `ContractInvocation` builders for every public user, admin/config, and read-only view entrypoint across `EscrowClient`, `DisputeClient`, and `ReputationClient`.
- **Typed ScVal Encoders & Parsers**: Canonical `ScVal` encoding (`scAddress`, `scU32`, `scU64`, `scI128`, `scString`, `scBytesN32`, `scAddressVec`, `milestonesToScVal`) and typed result decoding (`parseEscrowData`, `parseDisputeData`, `parseRating`, `parseReputationAggregate`, `parsePendingContractChange`).
- **High-Level RPC Helpers**: Dependency-light (`@stellar/stellar-sdk` only, browser & Node) `createRpcServer`, `simulateContractCall`, `invokeAndSubmit`, and `pollTransaction` with typed errors (`SdkSimulationError`, `SdkSubmissionError`, `SdkTransactionFailedError`, `SdkTransactionTimeoutError`).
- **Contract Error Parsers**: Human-readable translation for `HostError: Error(Contract, #N)` failure codes.

## Installation

```bash
npm install @stellar-freelance/sdk
```

## Usage

### 1. Synchronous Invocation Builders (Offline / Custom Signer)

```typescript
import { EscrowClient, DisputeClient } from "@stellar-freelance/sdk";

const escrow = new EscrowClient("CALNRFGMUI7MLNLWO445U2BSDENF6DENURHXXFFRT6PV5GSOQX7GZGP7");
const createCall = escrow.create({
  client: "G...",
  freelancer: "G...",
  token: "C...",
  milestones: [{ amount: "100.00", deadline: 1735689600n }],
  expiry: 1736294400n,
});
const fundCall = escrow.fund(1n);
const releaseCall = escrow.releaseMilestone(1n, 0);

const dispute = new DisputeClient("CB24TF5GPP7EA6VWK4KZWBHHSY6FWNV3DKOGSZSDK347EODGGNPN7IMF");
const raiseCall = dispute.raise(1n, escrow.contractId, "G...", "Missed milestone");
```

### 2. High-Level Read Views & Write Lifecycle

```typescript
import { Networks } from "@stellar/stellar-sdk";
import { EscrowClient, parseU64 } from "@stellar-freelance/sdk";

const escrow = new EscrowClient("CALNRFGMUI7MLNLWO445U2BSDENF6DENURHXXFFRT6PV5GSOQX7GZGP7", {
  rpcUrl: "http://localhost:8000/soroban/rpc",
  networkPassphrase: Networks.STANDALONE,
});

// Read-only simulation + typed parsing
const state = await escrow.fetchEscrow(1n);

// Build -> simulate -> assemble -> sign -> submit -> poll
const created = await escrow.submitInvocation(
  escrow.create({
    client: "G...",
    freelancer: "G...",
    token: "C...",
    milestones: [{ amount: 100_0000000n, deadline: 1735689600n }],
    expiry: 1736294400n,
  }),
  {
    sourceAddress: "G...",
    signTransaction: async (xdr, { networkPassphrase }) => wallet.signTransaction(xdr, { networkPassphrase }),
  },
  parseU64,
);
```

## Development, Sync & Release Workflow

`packages/sdk/src` is the canonical source of truth. Copies in `backend/src/lib/sdk` and `frontend/src/lib/sdk` are kept synchronized for standalone Docker builds:

```bash
# 1. Sync canonical SDK sources to backend and frontend
npm run sync:sdk

# 2. Verify no copy drift (enforced in CI)
node scripts/sync-sdk.js --check

# 3. Build, typecheck, and test the SDK
cd packages/sdk
npm ci
npx tsc --noEmit
npm run build
npm test
```

### Versioning & Publishing

1. Update `packages/sdk/package.json` version (SemVer).
2. Run `npm run sync:sdk` and commit both `packages/sdk` and the synced `backend/src/lib/sdk` + `frontend/src/lib/sdk` files.
3. Verify `npm run build` produces `dist/index.js` and `dist/index.d.ts` and all CI checks (`sdk` job) pass.
4. Tag and publish from `packages/sdk` (`npm publish --access public`).
