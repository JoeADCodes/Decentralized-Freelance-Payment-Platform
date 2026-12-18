import { describe, expect, it } from "vitest";
import nginxConf from "../../nginx.conf?raw";
import {
  applyCspToNginxConf,
  buildCspConnectSrc,
  FrontendConfigError,
  validateFrontendConfig,
} from "./config";

const VALID_PROD_ENV = {
  VITE_NETWORK: "testnet",
  VITE_API_URL: "https://api.example.com/",
  VITE_ESCROW_CONTRACT_ID: "CALNRFGMUI7MLNLWO445U2BSDENF6DENURHXXFFRT6PV5GSOQX7GZGP7",
  VITE_DISPUTE_CONTRACT_ID: "CB24TF5GPP7EA6VWK4KZWBHHSY6FWNV3DKOGSZSDK347EODGGNPN7IMF",
  VITE_REPUTATION_CONTRACT_ID: "CA5GXR4LVH5DYGB2RZDFAM3VNJW6LQ5EKUKURSLZBJGAH7LFJAOHKSET",
  VITE_USDC_CONTRACT_ID: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  VITE_XLM_CONTRACT_ID: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
};

describe("validateFrontendConfig (issue #543)", () => {
  it("accepts a complete production config and strips trailing slash from VITE_API_URL", () => {
    const cfg = validateFrontendConfig(VALID_PROD_ENV, { isProd: true });
    expect(cfg.network).toBe("testnet");
    expect(cfg.apiBaseUrl).toBe("https://api.example.com");
    expect(cfg.contracts.escrow).toBe(VALID_PROD_ENV.VITE_ESCROW_CONTRACT_ID);
    expect(cfg.contracts.xlm).toBe(VALID_PROD_ENV.VITE_XLM_CONTRACT_ID);
  });

  it("accepts explicit empty VITE_API_URL in production for same-origin /api proxy", () => {
    const cfg = validateFrontendConfig(
      { ...VALID_PROD_ENV, VITE_API_URL: "" },
      { isProd: true },
    );
    expect(cfg.apiBaseUrl).toBe("");
  });

  it("fails fast in production when VITE_NETWORK, VITE_API_URL, or contract IDs are missing", () => {
    expect(() => validateFrontendConfig({}, { isProd: true })).toThrow(FrontendConfigError);

    try {
      validateFrontendConfig({}, { isProd: true });
    } catch (err) {
      expect(err).toBeInstanceOf(FrontendConfigError);
      const issues = (err as FrontendConfigError).issues;
      expect(issues.some((i) => i.includes("VITE_NETWORK"))).toBe(true);
      expect(issues.some((i) => i.includes("VITE_API_URL"))).toBe(true);
      expect(issues.some((i) => i.includes("VITE_ESCROW_CONTRACT_ID"))).toBe(true);
      expect(issues.some((i) => i.includes("VITE_DISPUTE_CONTRACT_ID"))).toBe(true);
      expect(issues.some((i) => i.includes("VITE_REPUTATION_CONTRACT_ID"))).toBe(true);
      expect(issues.some((i) => i.includes("VITE_USDC_CONTRACT_ID"))).toBe(true);
      expect(issues.some((i) => i.includes("VITE_XLM_CONTRACT_ID"))).toBe(true);
    }
  });

  it("rejects invalid network, invalid API URL, and invalid contract strkeys", () => {
    expect(() =>
      validateFrontendConfig(
        {
          VITE_NETWORK: "staging",
          VITE_API_URL: "not-a-url",
          VITE_ESCROW_CONTRACT_ID: "bad-contract-id",
        },
        { isProd: false },
      ),
    ).toThrow(FrontendConfigError);
  });

  it("uses explicit dev defaults only outside production", () => {
    const cfg = validateFrontendConfig({}, { isProd: false });
    expect(cfg.network).toBe("testnet");
    expect(cfg.apiBaseUrl).toBe("http://localhost:3000");
    expect(cfg.contracts.escrow).toBe("");
  });
});

describe("buildCspConnectSrc & applyCspToNginxConf (issue #543)", () => {
  it("includes configured API origin and network RPC/Horizon without wildcards or unsafe expansions", () => {
    const connectSrc = buildCspConnectSrc({
      apiUrl: "https://api.freelance.example.com/v1",
      network: "mainnet",
      sentryDsn: "https://o12345.ingest.sentry.io/67890",
    });

    expect(connectSrc).toContain("'self'");
    expect(connectSrc).toContain("https://api.freelance.example.com");
    expect(connectSrc).toContain("https://soroban-mainnet.stellar.org");
    expect(connectSrc).toContain("https://horizon.stellar.org");
    expect(connectSrc).toContain("https://api.coingecko.com");
    expect(connectSrc).toContain("https://o12345.ingest.sentry.io");
    expect(connectSrc).not.toContain("unsafe-");
    expect(connectSrc).not.toMatch(/(?:^|\s)\*(?:\s|$)/);
  });

  it("updates nginx.conf CSP connect-src while preserving other security headers", () => {
    const connectSrc = buildCspConnectSrc({
      apiUrl: "https://api.custom-origin.io",
      network: "testnet",
    });
    const rendered = applyCspToNginxConf(nginxConf, connectSrc);

    expect(rendered).toContain("connect-src 'self' https://api.custom-origin.io");
    expect(rendered).toContain("https://soroban-testnet.stellar.org");
    expect(rendered).toContain("frame-ancestors 'none'");
  });
});
