import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Networks } from "@stellar/stellar-sdk";
import { formatConfigErrors, parseConfig } from "../lib/configSchema";

function repoFile(...segments: string[]): string {
  const cwd = process.cwd();
  const root = [cwd, path.resolve(cwd, "..")].find((dir) =>
    existsSync(path.join(dir, "docker-compose.yml")),
  );
  if (!root) throw new Error(`repo root not found from ${cwd}`);
  return readFileSync(path.join(root, ...segments), "utf8").replace(/\r/g, "");
}

const VALID_LOCAL_ENV = {
  NODE_ENV: "development",
  PORT: "3000",
  DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/freelance_stellar",
  JWT_SECRET: "dev-only-insecure-secret-change-me-please",
  STELLAR_NETWORK: "standalone",
  SOROBAN_RPC_URL: "http://stellar-standalone:8000/soroban/rpc",
  HORIZON_URL: "http://stellar-standalone:8000",
  ESCROW_CONTRACT_ID: "CALNRFGMUI7MLNLWO445U2BSDENF6DENURHXXFFRT6PV5GSOQX7GZGP7",
  DISPUTE_CONTRACT_ID: "CB24TF5GPP7EA6VWK4KZWBHHSY6FWNV3DKOGSZSDK347EODGGNPN7IMF",
  REPUTATION_CONTRACT_ID: "CA5GXR4LVH5DYGB2RZDFAM3VNJW6LQ5EKUKURSLZBJGAH7LFJAOHKSET",
  USDC_CONTRACT_ID: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  XLM_CONTRACT_ID: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  DEFAULT_ASSET: "USDC",
  ALLOW_UNAUTHENTICATED_METRICS: "true",
};

describe("Local standalone sandbox configuration (issue #544)", () => {
  it("accepts standalone network and http:// Soroban RPC in development", () => {
    const parsed = parseConfig(VALID_LOCAL_ENV);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.STELLAR_NETWORK).toBe("standalone");
      expect(parsed.data.SOROBAN_RPC_URL).toBe("http://stellar-standalone:8000/soroban/rpc");
    }
  });

  it("rejects standalone network in production", () => {
    const parsed = parseConfig({
      ...VALID_LOCAL_ENV,
      NODE_ENV: "production",
      JWT_SECRET: "a9B#kL2$mN7!pQ4^rT8&vX1*zW5@yC3%dF6",
      CORS_ORIGIN: "https://app.example.com",
      FRONTEND_URL: "https://app.example.com",
      SOROBAN_RPC_URL: "https://soroban-testnet.stellar.org",
      HORIZON_URL: "https://horizon-testnet.stellar.org",
      ALLOW_UNAUTHENTICATED_METRICS: "false",
      METRICS_TOKEN: "prod-metrics-token-123456",
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(formatConfigErrors(parsed)).toContain("STELLAR_NETWORK");
    }
  });

  it("wires standalone overrides in docker-compose.yml and docker-compose.local.yml", () => {
    const base = repoFile("docker-compose.yml");
    const local = repoFile("docker-compose.local.yml");

    expect(base).toContain("STELLAR_NETWORK: ${STELLAR_NETWORK:-testnet}");
    expect(base).toContain("SOROBAN_RPC_URL: ${SOROBAN_RPC_URL:-https://soroban-testnet.stellar.org}");
    expect(base).toContain("VITE_SOROBAN_RPC_URL:");

    expect(local).toContain("stellar-standalone:");
    expect(local).toContain("STELLAR_NETWORK: ${STELLAR_NETWORK:-standalone}");
    expect(local).toContain("SOROBAN_RPC_URL: ${SOROBAN_RPC_URL:-http://stellar-standalone:8000/soroban/rpc}");
    expect(local).toContain("VITE_NETWORK: ${VITE_NETWORK:-standalone}");
    expect(Networks.STANDALONE).toBe("Standalone Network ; February 2017");
  });
});
