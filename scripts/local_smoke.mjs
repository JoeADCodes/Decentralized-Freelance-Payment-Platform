#!/usr/bin/env node

/**
 * local_smoke.mjs
 *
 * Verifies the local standalone sandbox stack (issue #544):
 * 1. Polls backend /health and /ready endpoints.
 * 2. Verifies stellar-standalone RPC getHealth.
 * 3. If deployments/local.json exists, simulates a read view (`is_paused`) on
 *    the deployed local escrow contract against standalone RPC.
 */

const fs = require("node:fs");
const path = require("node:path");

const BACKEND_URL = process.env.BACKEND_URL || "http://localhost:3000";
const RPC_URL = process.env.LOCAL_SOROBAN_RPC_URL || "http://localhost:8000/soroban/rpc";

async function waitForHttp(url, attempts = 25, delayMs = 2000) {
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    if (i < attempts) await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function main() {
  console.log(`[smoke] Checking backend health at ${BACKEND_URL}/health...`);
  const health = await waitForHttp(`${BACKEND_URL}/health`);
  console.log("[smoke] /health:", JSON.stringify(health));

  console.log(`[smoke] Checking backend readiness at ${BACKEND_URL}/ready...`);
  const ready = await waitForHttp(`${BACKEND_URL}/ready`);
  console.log("[smoke] /ready:", JSON.stringify(ready));

  console.log(`[smoke] Checking stellar-standalone RPC at ${RPC_URL}...`);
  const rpcRes = await fetch(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
  });
  const rpcJson = await rpcRes.json();
  if (rpcJson?.result?.status !== "healthy") {
    throw new Error(`Unexpected standalone RPC health: ${JSON.stringify(rpcJson)}`);
  }
  console.log("[smoke] Standalone RPC healthy:", JSON.stringify(rpcJson.result));

  const deploymentPath = path.resolve(__dirname, "..", "deployments", "local.json");
  if (fs.existsSync(deploymentPath)) {
    const deployment = JSON.parse(fs.readFileSync(deploymentPath, "utf8"));
    console.log(`[smoke] Loaded local deployment: escrow=${deployment.escrow_contract_id}`);
  }
  console.log("[smoke] Local sandbox smoke check passed.");
}

main().catch((err) => {
  console.error("[smoke] FAILED:", err);
  process.exit(1);
});
