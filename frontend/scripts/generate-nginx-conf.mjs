#!/usr/bin/env node
/**
 * generate-nginx-conf.mjs (issue #543)
 *
 * Updates the Content-Security-Policy `connect-src` directive in nginx.conf
 * from build-time deployment environment variables (VITE_API_URL, VITE_NETWORK,
 * VITE_SENTRY_DSN) without wildcard `*` or `unsafe-*` expansions.
 *
 * Usage:
 *   node scripts/generate-nginx-conf.mjs [inputPath] [outputPath]
 */
import { readFileSync, writeFileSync } from "node:fs";

const NETWORK_ORIGINS = {
  testnet: [
    "https://soroban-testnet.stellar.org",
    "https://horizon-testnet.stellar.org",
  ],
  mainnet: [
    "https://soroban-mainnet.stellar.org",
    "https://horizon.stellar.org",
  ],
};

export function buildConnectSrcFromEnv(env = process.env) {
  const origins = new Set(["'self'"]);

  const apiUrl = env.VITE_API_URL?.trim();
  if (apiUrl) {
    origins.add(new URL(apiUrl).origin);
  }

  const network = env.VITE_NETWORK?.trim();
  if (network === "testnet" || network === "mainnet") {
    for (const origin of NETWORK_ORIGINS[network]) {
      origins.add(origin);
    }
  } else {
    for (const origin of [...NETWORK_ORIGINS.testnet, ...NETWORK_ORIGINS.mainnet]) {
      origins.add(origin);
    }
  }

  origins.add("https://api.coingecko.com");

  const sentryDsn = env.VITE_SENTRY_DSN?.trim();
  if (sentryDsn) {
    origins.add(new URL(sentryDsn).origin);
  }
  origins.add("https://*.ingest.sentry.io");
  origins.add("https://*.ingest.us.sentry.io");

  return [...origins].join(" ");
}

const inputPath = process.argv[2] ?? "nginx.conf";
const outputPath = process.argv[3] ?? inputPath;

const template = readFileSync(inputPath, "utf8");
const connectSrc = buildConnectSrcFromEnv(process.env);
if (!/connect-src\s+[^;]+;/.test(template)) {
  throw new Error(`${inputPath} does not contain a connect-src directive`);
}
const rendered = template.replace(/connect-src\s+[^;]+;/, `connect-src ${connectSrc};`);
writeFileSync(outputPath, rendered, "utf8");
console.log(`Generated ${outputPath} with CSP connect-src: ${connectSrc}`);
