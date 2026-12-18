#!/usr/bin/env node

/**
 * sync-sdk.js
 *
 * Ensures that the SDK source files in packages/sdk/src/ are synchronized
 * across the backend and frontend lib/sdk directories for local development
 * and standalone Docker builds.
 *
 * Usage:
 *   node scripts/sync-sdk.js          # Copy canonical SDK sources to backend & frontend
 *   node scripts/sync-sdk.js --check  # Fail (exit 1) if any copy has drifted
 */

const fs = require("node:fs");
const path = require("node:path");

const rootDir = path.resolve(__dirname, "..");
const sdkSrcDir = path.join(rootDir, "packages", "sdk", "src");
const backendSdkDir = path.join(rootDir, "backend", "src", "lib", "sdk");
const frontendSdkDir = path.join(rootDir, "frontend", "src", "lib", "sdk");

const filesToSync = [
  "types.ts",
  "scval.ts",
  "parsers.ts",
  "builders.ts",
  "errors.ts",
  "rpc.ts",
  "client.ts",
  "index.ts",
];

const checkOnly = process.argv.includes("--check");
const drifted = [];

for (const destDir of [backendSdkDir, frontendSdkDir]) {
  if (!checkOnly && !fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
  }
  for (const file of filesToSync) {
    const src = path.join(sdkSrcDir, file);
    const dest = path.join(destDir, file);
    if (!fs.existsSync(src)) {
      if (checkOnly) {
        drifted.push(`Missing canonical source: ${path.relative(rootDir, src)}`);
      }
      continue;
    }
    const content = fs.readFileSync(src, "utf8");
    if (checkOnly) {
      if (!fs.existsSync(dest)) {
        drifted.push(`Missing copy: ${path.relative(rootDir, dest)}`);
        continue;
      }
      const destContent = fs.readFileSync(dest, "utf8");
      if (destContent !== content) {
        drifted.push(`Drifted copy: ${path.relative(rootDir, dest)}`);
      }
    } else {
      fs.writeFileSync(dest, content, "utf8");
    }
  }
}

if (checkOnly) {
  if (drifted.length > 0) {
    console.error("SDK copy drift detected:");
    for (const msg of drifted) {
      console.error(`  - ${msg}`);
    }
    console.error("Run `npm run sync:sdk` from the repository root to synchronize.");
    process.exit(1);
  }
  console.log("SDK copies in backend and frontend match packages/sdk/src.");
} else {
  console.log("SDK files synchronized successfully to backend and frontend workspaces.");
}
