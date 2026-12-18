import { beforeEach, describe, expect, it, vi } from "vitest";
import * as Sentry from "@sentry/react";
import {
  categorizeError,
  sanitizeSensitiveData,
  sanitizeObject,
  sanitizeSentryEvent,
  initSentry,
  captureFrontendError,
} from "./monitoring";

vi.mock("@sentry/react", () => ({
  init: vi.fn(),
  captureException: vi.fn(),
  withScope: vi.fn((callback) => {
    const scope = {
      setTag: vi.fn(),
      setExtra: vi.fn(),
      setExtras: vi.fn(),
      addBreadcrumb: vi.fn(),
    };
    callback(scope);
    return scope;
  }),
}));

describe("Frontend Error Categorization (issue #308)", () => {
  it("categorizes Freighter, LOBSTR, and wallet rejection errors as WalletError", () => {
    expect(categorizeError(new Error("Freighter wallet not found"))).toBe("WalletError");
    expect(categorizeError(new Error("LOBSTR extension disconnected"))).toBe("WalletError");
    expect(categorizeError(new Error("User declined transaction"))).toBe("WalletError");
    expect(categorizeError(new Error("Transaction was not signed"))).toBe("WalletError");
    expect(categorizeError(new Error("Albedo signer failed"))).toBe("UnknownError");
  });

  it("categorizes RPC, Horizon, and fetch errors as NetworkError", () => {
    expect(categorizeError(new Error("Failed to fetch"))).toBe("NetworkError");
    expect(categorizeError(new Error("Soroban RPC returned 504 gateway timeout"))).toBe("NetworkError");
    expect(categorizeError(new Error("Horizon server unreachable"))).toBe("NetworkError");
  });

  it("categorizes schema parsing and validation errors as ValidationError", () => {
    expect(categorizeError(new Error("Invalid Stellar address in schema"))).toBe("ValidationError");
    expect(categorizeError(new Error("Zod validation error: missing amount"))).toBe("ValidationError");
  });

  it("categorizes React component render crashes as RenderError", () => {
    expect(categorizeError(new Error("Minified React error #185"))).toBe("RenderError");
    expect(categorizeError(new Error("Render exploded inside component tree"))).toBe("RenderError");
  });

  it("falls back to UnknownError for generic errors", () => {
    expect(categorizeError(new Error("Something unexpected happened"))).toBe("UnknownError");
    expect(categorizeError(null)).toBe("UnknownError");
  });
});

describe("Sensitive Credential Sanitization (issue #308)", () => {
  it("redacts 56-character Stellar secret keys (S...)", () => {
    const secret = "SB3M6P4Z2E6HJJYZD6QYFX4C6XWFF7FXX2Y4Z6QYFX4C6XWFF7FXX2Y4";
    const msg = `Failed to sign transaction with key ${secret} at step 2`;
    const sanitized = sanitizeSensitiveData(msg);

    expect(sanitized).not.toContain(secret);
    expect(sanitized).toContain("[REDACTED_STELLAR_SECRET]");
  });

  it("redacts 64-character private key hex strings", () => {
    const hex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const msg = `Private key dump: ${hex}`;
    const sanitized = sanitizeSensitiveData(msg);

    expect(sanitized).not.toContain(hex);
    expect(sanitized).toContain("[REDACTED_PRIVATE_KEY]");
  });

  it("redacts JWT bearer tokens", () => {
    const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUPvYn_k4g";
    const msg = `Authorization: Bearer ${jwt}`;
    const sanitized = sanitizeSensitiveData(msg);

    expect(sanitized).not.toContain(jwt);
    expect(sanitized).toContain("[REDACTED_JWT_TOKEN]");
  });

  it("recursively sanitizes sensitive objects and keys", () => {
    const data = {
      user: "GCLIENT",
      privateKey: "some-raw-private-data",
      secret: "SB3M6P4Z2E6HJJYZD6QYFX4C6XWFF7FXX2Y4Z6QYFX4C6XWFF7FXX2Y4",
      nested: {
        token: "secret-token",
        note: "Normal note with key 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      },
    };

    const sanitized = sanitizeObject(data);
    expect(sanitized.user).toBe("GCLIENT");
    expect(sanitized.privateKey).toBe("[REDACTED]");
    expect(sanitized.secret).toBe("[REDACTED]");
    expect(sanitized.nested.token).toBe("[REDACTED]");
    expect(sanitized.nested.note).toContain("[REDACTED_PRIVATE_KEY]");
  });
});

describe("Sentry Initialization and Capture (issue #308)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns false and gracefully does not initialize when DSN is empty", () => {
    expect(initSentry("")).toBe(false);
    expect(initSentry(undefined)).toBe(false);
    expect(Sentry.init).not.toHaveBeenCalled();
  });

  it("initializes Sentry when DSN is configured", () => {
    const dsn = "https://examplePublicKey@o0.ingest.sentry.io/0";
    expect(initSentry(dsn)).toBe(true);
    expect(Sentry.init).toHaveBeenCalledWith(
      expect.objectContaining({
        dsn,
      }),
    );
  });

  it("captures frontend error and scopes tags, breadcrumbs, and sanitized stacks", () => {
    const secret = "SB3M6P4Z2E6HJJYZD6QYFX4C6XWFF7FXX2Y4Z6QYFX4C6XWFF7FXX2Y4";
    const err = new Error(`Wallet signing failed with ${secret}`);

    captureFrontendError(err, {
      componentStack: "\n    in BrokenComponent\n    in App",
      route: "/jobs/123",
      walletType: "freighter",
    });

    expect(Sentry.withScope).toHaveBeenCalled();
    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.not.stringContaining(secret),
      }),
    );
  });
});

describe("Comprehensive Event Sanitization (#536)", () => {
  const stellarAddr = "GBPLJHDI6RPLS4EEJJTM7EVEV3UNTXLFAACWA63QSTHGLWH5RO3LQ75B";
  const txHash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const jwt =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUPvYn_k4g";

  it("sanitizes extra, contexts, user, tags, and request metadata in beforeSend", () => {
    initSentry("https://examplePublicKey@o0.ingest.sentry.io/0");
    const initCalls = vi.mocked(Sentry.init).mock.calls;
    const initCall = initCalls[initCalls.length - 1]?.[0];
    expect(initCall?.beforeSend).toBeTypeOf("function");

    const event = sanitizeSentryEvent({
      message: `Error for ${stellarAddr}`,
      extra: {
        txHash,
        ledger: 12345,
        apiBaseUrl: "https://api.custom-freelance.example.com",
        nested: {
          email: "alice@example.com",
          stellarAddress: stellarAddr,
        },
      },
      contexts: {
        wallet: {
          walletType: "lobstr",
          seedPhrase: "abandon ability able about",
        },
      },
      tags: {
        route: "/jobs/42",
        userEmail: "bob@example.com",
      },
      user: {
        id: stellarAddr,
        email: "alice@example.com",
        ip_address: "203.0.113.42",
      },
      request: {
        url: `https://api.custom-freelance.example.com/api/jobs?token=${jwt}`,
        query_string: `email=alice@example.com&address=${stellarAddr}`,
        headers: {
          Authorization: `Bearer ${jwt}`,
          "x-api-key": "super-secret-api-key",
          "content-type": "application/json",
        },
        cookies: {
          session: "raw-cookie-val",
        },
        data: {
          privateKey: "hex-secret",
          escrowId: "7",
        },
      },
    });

    expect(event.message).toBe("Error for [REDACTED_STELLAR_ADDRESS]");
    expect(event.extra?.txHash).toBe(txHash);
    expect(event.extra?.ledger).toBe(12345);
    expect(event.extra?.apiBaseUrl).toBe("https://api.custom-freelance.example.com");
    expect((event.extra?.nested as Record<string, unknown>).email).toBe("[REDACTED]");
    expect((event.extra?.nested as Record<string, unknown>).stellarAddress).toBe(
      "[REDACTED]",
    );
    expect((event.contexts?.wallet as Record<string, unknown>).walletType).toBe("lobstr");
    expect((event.contexts?.wallet as Record<string, unknown>).seedPhrase).toBe("[REDACTED]");
    expect(event.tags?.route).toBe("/jobs/42");
    expect(event.tags?.userEmail).toBe("[REDACTED]");
    expect(event.user?.id).toBe("[REDACTED_STELLAR_ADDRESS]");
    expect(event.user?.email).toBe("[REDACTED]");
    expect(event.user?.ip_address).toBe("[REDACTED]");
    expect(event.request?.url).toBe(
      "https://api.custom-freelance.example.com/api/jobs?token=[REDACTED_JWT_TOKEN]",
    );
    expect(event.request?.query_string).toBe(
      "email=[REDACTED_EMAIL]&address=[REDACTED_STELLAR_ADDRESS]",
    );
    expect(event.request?.headers?.Authorization).toBe("[REDACTED]");
    expect(event.request?.headers?.["x-api-key"]).toBe("[REDACTED]");
    expect(event.request?.headers?.["content-type"]).toBe("application/json");
    expect((event.request?.data as Record<string, unknown>).privateKey).toBe("[REDACTED]");
    expect((event.request?.data as Record<string, unknown>).escrowId).toBe("7");
  });

  it("does not over-redact benign keys containing sensitive substrings", () => {
    const input = {
      keyboardLayout: "qwerty",
      monkeyPatch: true,
      keystoneVersion: "1.2.3",
      txHash,
    };

    const sanitized = sanitizeObject(input);
    expect(sanitized.keyboardLayout).toBe("qwerty");
    expect(sanitized.monkeyPatch).toBe(true);
    expect(sanitized.keystoneVersion).toBe("1.2.3");
    expect(sanitized.txHash).toBe(txHash);
  });

  it("handles cyclic objects and deep nesting safely", () => {
    const cyclic: Record<string, unknown> = { name: "root" };
    cyclic.self = cyclic;

    const sanitizedCyclic = sanitizeObject(cyclic);
    expect(sanitizedCyclic.name).toBe("root");
    expect(sanitizedCyclic.self).toBe("[Circular]");

    let deep: Record<string, unknown> = { leaf: "ok" };
    for (let i = 0; i < 15; i++) {
      deep = { child: deep };
    }
    const sanitizedDeep = sanitizeObject(deep);
    let cursor: unknown = sanitizedDeep;
    for (let i = 0; i < 11; i++) {
      cursor = (cursor as Record<string, unknown>).child;
    }
    expect(cursor).toBe("[MaxDepth]");
  });
});
