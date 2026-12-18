# Local Soroban Sandbox (`stellar-standalone`)

This guide explains how to run the full stack locally against the containerized `stellar-standalone` Soroban RPC node instead of public Stellar Testnet.

## One-Command Bootstrap & Smoke Test

Prerequisites: Docker, Rust/Cargo + `stellar` CLI (`v28.1.0+`), and Node.js 20+.

```bash
./scripts/local-bootstrap.sh
```

This script:
1. Starts `postgres` and `stellar-standalone` (port `8000`) and waits for RPC health.
2. Builds the `escrow`, `dispute`, and `reputation` Soroban WASMs.
3. Generates/funds a `local-admin` keypair via Friendbot, deploys and initializes all three contracts plus native XLM and test USDC SACs.
4. Writes `.env.local` and `deployments/local.json` with `STELLAR_NETWORK=standalone` and local HTTP RPC URLs.
5. Starts `backend` (`http://localhost:3000`) and `frontend` (`http://localhost:5173`) using `docker-compose.yml` + `docker-compose.local.yml`.
6. Runs `node scripts/local_smoke.mjs` to verify `/health`, `/ready`, and standalone RPC health.

## Running Backend & Frontend E2E Tests Locally (Matching CI)

```bash
# 1. SDK checks & drift verification
node scripts/sync-sdk.js --check
cd packages/sdk && npm ci && npm run typecheck && npm run build && npm run test:coverage

# 2. Backend integration e2e suite (with Postgres)
cd backend && npm run test:e2e

# 3. Frontend Playwright e2e suite
cd frontend && npx playwright test
```
