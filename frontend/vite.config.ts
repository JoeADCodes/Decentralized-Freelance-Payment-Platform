import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { StrKey } from "@stellar/stellar-sdk";

function validateFrontendEnvPlugin(): Plugin {
  return {
    name: "validate-frontend-env",
    configResolved(resolved) {
      if (resolved.command !== "build") return;
      const env = loadEnv(resolved.mode, resolved.envDir, "VITE_");
      const strict = env.VITE_STRICT_CONFIG === "true";
      const issues: string[] = [];

      const network = env.VITE_NETWORK?.trim();
      if (network && network !== "testnet" && network !== "mainnet") {
        issues.push(`VITE_NETWORK="${network}" is invalid (expected 'testnet' or 'mainnet')`);
      } else if (strict && !network) {
        issues.push("VITE_NETWORK is required when VITE_STRICT_CONFIG=true");
      }

      if (env.VITE_API_URL !== undefined) {
        const apiUrl = env.VITE_API_URL.trim();
        if (apiUrl !== "") {
          try {
            const parsed = new URL(apiUrl);
            if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
              issues.push(`VITE_API_URL="${apiUrl}" must use http: or https:`);
            }
          } catch {
            issues.push(`VITE_API_URL="${apiUrl}" is not a valid URL`);
          }
        }
      } else if (strict) {
        issues.push("VITE_API_URL is required when VITE_STRICT_CONFIG=true");
      }

      for (const key of [
        "VITE_ESCROW_CONTRACT_ID",
        "VITE_DISPUTE_CONTRACT_ID",
        "VITE_REPUTATION_CONTRACT_ID",
        "VITE_USDC_CONTRACT_ID",
        "VITE_XLM_CONTRACT_ID",
      ]) {
        const val = env[key]?.trim() ?? "";
        if (val && !StrKey.isValidContract(val)) {
          issues.push(`${key}="${val}" is not a valid Stellar contract strkey (C...)`);
        } else if (strict && !val) {
          issues.push(`${key} is required when VITE_STRICT_CONFIG=true`);
        }
      }

      if (issues.length > 0) {
        throw new Error(`Invalid frontend build configuration:\n  - ${issues.join("\n  - ")}`);
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), validateFrontendEnvPlugin()],
  server: {
    proxy: {
      "/api": {
        target: "http://localhost:3000",
        changeOrigin: true,
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          stellar: ["@stellar/stellar-sdk"],
          vendor: ["react", "react-dom", "react-router-dom"],
        },
      },
    },
  },
});
