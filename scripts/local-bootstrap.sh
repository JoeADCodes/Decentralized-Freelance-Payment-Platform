#!/usr/bin/env bash
set -euo pipefail

# One-command local Soroban sandbox bootstrap + smoke test (issue #544).
# Starts Postgres + stellar-standalone, builds & deploys contracts, writes
# .env.local and deployments/local.json, starts backend + frontend, and runs
# a live escrow create/fund smoke check against stellar-standalone.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

RPC_URL="${LOCAL_SOROBAN_RPC_URL:-http://localhost:8000/soroban/rpc}"
HORIZON_URL="${LOCAL_HORIZON_URL:-http://localhost:8000}"
ENV_FILE="${ROOT_DIR}/.env.local"
DEPLOYMENT_FILE="${ROOT_DIR}/deployments/local.json"

echo "[local-bootstrap] Starting postgres and stellar-standalone..."
docker compose up -d postgres stellar-standalone

echo "[local-bootstrap] Waiting for stellar-standalone RPC health..."
for i in $(seq 1 30); do
  if curl -sf "$RPC_URL" -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' -H 'Content-Type: application/json' | grep -q '"healthy"'; then
    echo "[local-bootstrap] stellar-standalone is healthy."
    break
  fi
  if [ "$i" -eq 30 ]; then
    echo "[local-bootstrap] ERROR: stellar-standalone did not become healthy in time." >&2
    exit 1
  fi
  sleep 2
done

echo "[local-bootstrap] Building Soroban contracts..."
(cd contracts && stellar contract build)

echo "[local-bootstrap] Generating and funding local admin identity..."
stellar keys generate local-admin --overwrite >/dev/null 2>&1 || true
ADMIN_ADDR="$(stellar keys address local-admin)"
curl -sf "${HORIZON_URL}/friendbot?addr=${ADMIN_ADDR}" >/dev/null

NET_FLAGS=(--rpc-url "$RPC_URL" --network-passphrase "Standalone Network ; February 2017")

echo "[local-bootstrap] Deploying contracts to stellar-standalone..."
DISPUTE_ID="$(stellar contract deploy --wasm contracts/target/wasm32v1-none/release/dispute.wasm --source local-admin "${NET_FLAGS[@]}" -- --admin "$ADMIN_ADDR")"
ESCROW_ID="$(stellar contract deploy --wasm contracts/target/wasm32v1-none/release/escrow.wasm --source local-admin "${NET_FLAGS[@]}" -- --admin "$ADMIN_ADDR")"
REPUTATION_ID="$(stellar contract deploy --wasm contracts/target/wasm32v1-none/release/reputation.wasm --source local-admin "${NET_FLAGS[@]}" -- --admin "$ADMIN_ADDR")"
XLM_ID="$(stellar contract asset deploy --asset native --source local-admin "${NET_FLAGS[@]}" 2>/dev/null || stellar contract id asset --asset native "${NET_FLAGS[@]}")"
USDC_ID="$(stellar contract asset deploy --asset "USDC:${ADMIN_ADDR}" --source local-admin "${NET_FLAGS[@]}")"

echo "[local-bootstrap] Initializing contracts..."
stellar contract invoke --id "$DISPUTE_ID" --source local-admin "${NET_FLAGS[@]}" -- init --admin "$ADMIN_ADDR" --arbitrators "[\"${ADMIN_ADDR}\"]" --threshold 1 >/dev/null
stellar contract invoke --id "$ESCROW_ID" --source local-admin "${NET_FLAGS[@]}" -- init --admin "$ADMIN_ADDR" --dispute_contract "$DISPUTE_ID" >/dev/null
stellar contract invoke --id "$REPUTATION_ID" --source local-admin "${NET_FLAGS[@]}" -- init --admin "$ADMIN_ADDR" --escrow_contract "$ESCROW_ID" >/dev/null

cat > "$DEPLOYMENT_FILE" <<EOF
{
  "network": "standalone",
  "rpc_url": "${RPC_URL}",
  "admin": "${ADMIN_ADDR}",
  "escrow_contract_id": "${ESCROW_ID}",
  "dispute_contract_id": "${DISPUTE_ID}",
  "reputation_contract_id": "${REPUTATION_ID}",
  "xlm_contract_id": "${XLM_ID}",
  "usdc_contract_id": "${USDC_ID}"
}
EOF

cat > "$ENV_FILE" <<EOF
STELLAR_NETWORK=standalone
SOROBAN_RPC_URL=http://stellar-standalone:8000/soroban/rpc
HORIZON_URL=http://stellar-standalone:8000
ESCROW_CONTRACT_ID=${ESCROW_ID}
DISPUTE_CONTRACT_ID=${DISPUTE_ID}
REPUTATION_CONTRACT_ID=${REPUTATION_ID}
XLM_CONTRACT_ID=${XLM_ID}
USDC_CONTRACT_ID=${USDC_ID}
DEFAULT_ASSET=XLM
ALLOW_UNAUTHENTICATED_METRICS=true

VITE_NETWORK=standalone
VITE_SOROBAN_RPC_URL=${RPC_URL}
VITE_HORIZON_URL=${HORIZON_URL}
VITE_ESCROW_CONTRACT_ID=${ESCROW_ID}
VITE_DISPUTE_CONTRACT_ID=${DISPUTE_ID}
VITE_REPUTATION_CONTRACT_ID=${REPUTATION_ID}
VITE_XLM_CONTRACT_ID=${XLM_ID}
VITE_USDC_CONTRACT_ID=${USDC_ID}
EOF

echo "[local-bootstrap] Wrote ${ENV_FILE} and ${DEPLOYMENT_FILE}."
echo "[local-bootstrap] Starting backend + frontend with local sandbox profile..."
docker compose --env-file "$ENV_FILE" -f docker-compose.yml -f docker-compose.local.yml up -d --build

echo "[local-bootstrap] Running local smoke test..."
node scripts/local_smoke.mjs

echo "[local-bootstrap] Done! Frontend: http://localhost:5173 | Backend: http://localhost:3000"
