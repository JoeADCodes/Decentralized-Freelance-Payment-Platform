import { Networks, StrKey } from "@stellar/stellar-sdk";

export type NetworkName = "testnet" | "mainnet";

export const NETWORK_CONFIG = {
  testnet: {
    networkPassphrase: Networks.TESTNET,
    rpcUrl: "https://soroban-testnet.stellar.org",
    horizonUrl: "https://horizon-testnet.stellar.org",
  },
  mainnet: {
    networkPassphrase: Networks.PUBLIC,
    rpcUrl: "https://soroban-mainnet.stellar.org",
    horizonUrl: "https://horizon.stellar.org",
  },
} as const;

export interface FrontendEnvInput {
  VITE_NETWORK?: string;
  VITE_API_URL?: string;
  VITE_ESCROW_CONTRACT_ID?: string;
  VITE_DISPUTE_CONTRACT_ID?: string;
  VITE_REPUTATION_CONTRACT_ID?: string;
  VITE_USDC_CONTRACT_ID?: string;
  VITE_XLM_CONTRACT_ID?: string;
  VITE_READONLY_SOURCE?: string;
  VITE_SENTRY_DSN?: string;
  PROD?: boolean;
  MODE?: string;
}

export interface ValidatedFrontendConfig {
  network: NetworkName;
  networkPassphrase: string;
  rpcUrl: string;
  horizonUrl: string;
  apiBaseUrl: string;
  contracts: {
    escrow: string;
    dispute: string;
    reputation: string;
    usdc: string;
    xlm: string;
  };
  readonlySource: string;
  sentryDsn: string;
  isProd: boolean;
}

export class FrontendConfigError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(
      `Invalid frontend configuration:\n${issues.map((i) => `  - ${i}`).join("\n")}`,
    );
    this.name = "FrontendConfigError";
    this.issues = issues;
  }
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Validate frontend build/runtime configuration.
 *
 * - In development/test (`isProd === false`):
 *   - `VITE_NETWORK` defaults to `"testnet"` when unset/empty, but invalid values fail.
 *   - `VITE_API_URL` defaults to `"http://localhost:3000"` when `undefined` (`""` stays `""`).
 *   - Contract IDs may be empty in dev/unit tests, but any non-empty ID must be a valid `C...` strkey.
 * - In production (`isProd === true`):
 *   - `VITE_NETWORK` must be explicitly `"testnet"` or `"mainnet"`.
 *   - `VITE_API_URL` must be explicitly set (`""` for same-origin `/api` proxy or a valid `http(s)://` URL); never silently defaults to `http://localhost:3000`.
 *   - All five contract IDs (`VITE_ESCROW_CONTRACT_ID`, `VITE_DISPUTE_CONTRACT_ID`, `VITE_REPUTATION_CONTRACT_ID`, `VITE_USDC_CONTRACT_ID`, `VITE_XLM_CONTRACT_ID`) must be non-empty valid `C...` contract strkeys.
 */
export function validateFrontendConfig(
  env: FrontendEnvInput,
  options: { isProd?: boolean } = {},
): ValidatedFrontendConfig {
  const isProd = options.isProd ?? Boolean(env.PROD);
  const issues: string[] = [];

  // 1. Network
  const rawNetwork = env.VITE_NETWORK?.trim();
  let network: NetworkName = "testnet";
  if (!rawNetwork) {
    if (isProd) {
      issues.push("VITE_NETWORK is required in production (expected 'testnet' or 'mainnet')");
    }
  } else if (rawNetwork === "testnet" || rawNetwork === "mainnet") {
    network = rawNetwork;
  } else {
    issues.push(
      `VITE_NETWORK="${rawNetwork}" is invalid (expected 'testnet' or 'mainnet')`,
    );
  }

  // 2. API base URL
  let apiBaseUrl = "http://localhost:3000";
  if (env.VITE_API_URL === undefined) {
    if (isProd) {
      issues.push(
        "VITE_API_URL is required in production (set to '' for same-origin /api proxy or an explicit https:// origin)",
      );
    }
  } else {
    const trimmedApi = env.VITE_API_URL.trim();
    if (trimmedApi === "") {
      apiBaseUrl = "";
    } else if (!isValidHttpUrl(trimmedApi)) {
      issues.push(
        `VITE_API_URL="${env.VITE_API_URL}" must be a valid http:// or https:// URL (or empty string for same-origin /api proxy)`,
      );
    } else {
      apiBaseUrl = trimmedApi.replace(/\/+$/, "");
    }
  }

  // 3. Contract IDs
  const contractFields: Array<{ key: keyof FrontendEnvInput; name: keyof ValidatedFrontendConfig["contracts"] }> = [
    { key: "VITE_ESCROW_CONTRACT_ID", name: "escrow" },
    { key: "VITE_DISPUTE_CONTRACT_ID", name: "dispute" },
    { key: "VITE_REPUTATION_CONTRACT_ID", name: "reputation" },
    { key: "VITE_USDC_CONTRACT_ID", name: "usdc" },
    { key: "VITE_XLM_CONTRACT_ID", name: "xlm" },
  ];

  const contracts: ValidatedFrontendConfig["contracts"] = {
    escrow: "",
    dispute: "",
    reputation: "",
    usdc: "",
    xlm: "",
  };

  for (const { key, name } of contractFields) {
    const val = (env[key] as string | undefined)?.trim() ?? "";
    if (!val) {
      if (isProd) {
        issues.push(`${key} is required in production`);
      }
    } else if (!StrKey.isValidContract(val)) {
      issues.push(`${key}="${val}" is not a valid Stellar contract strkey (C...)`);
    } else {
      contracts[name] = val;
    }
  }

  if (issues.length > 0) {
    throw new FrontendConfigError(issues);
  }

  const netCfg = NETWORK_CONFIG[network];
  return {
    network,
    networkPassphrase: netCfg.networkPassphrase,
    rpcUrl: netCfg.rpcUrl,
    horizonUrl: netCfg.horizonUrl,
    apiBaseUrl,
    contracts,
    readonlySource: env.VITE_READONLY_SOURCE?.trim() ?? "",
    sentryDsn: env.VITE_SENTRY_DSN?.trim() ?? "",
    isProd,
  };
}

/**
 * Build a minimal, strict CSP `connect-src` directive value from deployment
 * origins without wildcard `*` or `unsafe-*` expansions.
 */
export function buildCspConnectSrc(options: {
  apiUrl?: string;
  network?: NetworkName;
  rpcUrl?: string;
  horizonUrl?: string;
  sentryDsn?: string;
} = {}): string {
  const origins = new Set<string>(["'self'"]);

  if (options.apiUrl && options.apiUrl.trim() !== "") {
    const apiOrigin = new URL(options.apiUrl.trim()).origin;
    origins.add(apiOrigin);
  }

  if (options.network) {
    const net = NETWORK_CONFIG[options.network];
    origins.add(new URL(net.rpcUrl).origin);
    origins.add(new URL(net.horizonUrl).origin);
  } else {
    origins.add(new URL(NETWORK_CONFIG.testnet.rpcUrl).origin);
    origins.add(new URL(NETWORK_CONFIG.testnet.horizonUrl).origin);
    origins.add(new URL(NETWORK_CONFIG.mainnet.rpcUrl).origin);
    origins.add(new URL(NETWORK_CONFIG.mainnet.horizonUrl).origin);
  }

  if (options.rpcUrl) origins.add(new URL(options.rpcUrl).origin);
  if (options.horizonUrl) origins.add(new URL(options.horizonUrl).origin);

  // Fiat price feed (frontend/src/lib/prices.ts)
  origins.add("https://api.coingecko.com");

  // Sentry ingest
  if (options.sentryDsn && options.sentryDsn.trim() !== "") {
    origins.add(new URL(options.sentryDsn.trim()).origin);
  }
  origins.add("https://*.ingest.sentry.io");
  origins.add("https://*.ingest.us.sentry.io");

  return [...origins].join(" ");
}

/**
 * Replace the `connect-src ...;` directive in an nginx.conf template with the
 * computed deployment origins.
 */
export function applyCspToNginxConf(nginxTemplate: string, connectSrc: string): string {
  if (!/connect-src\s+[^;]+;/.test(nginxTemplate)) {
    throw new Error("nginx.conf template does not contain a connect-src directive");
  }
  return nginxTemplate.replace(/connect-src\s+[^;]+;/, `connect-src ${connectSrc};`);
}

let cachedConfig: ValidatedFrontendConfig | null = null;

/**
 * Resolve and cache the validated frontend runtime configuration.
 * In Vitest (`import.meta.env.VITEST`), `isProd` is forced to `false` unless
 * `validateFrontendConfig` is called directly in unit tests.
 */
export function getFrontendConfig(): ValidatedFrontendConfig {
  if (cachedConfig) return cachedConfig;
  const env = import.meta.env as unknown as FrontendEnvInput & { VITEST?: boolean };
  const isProd = Boolean(env.PROD) && !env.VITEST;
  cachedConfig = validateFrontendConfig(env, { isProd });
  return cachedConfig;
}
