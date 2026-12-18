/**
 * monitoring.ts
 *
 * Frontend error monitoring, structured categorization, and Sentry integration (issue #308).
 *
 * - Driven optionally by VITE_SENTRY_DSN
 * - Categorizes errors (WalletError, NetworkError, ValidationError, RenderError, UnknownError)
 * - Strips sensitive credentials (Stellar secret keys, private keys, JWTs) from breadcrumbs and payloads
 * - Captures context: browser wallet type, active route, component stack trace
 */

import * as Sentry from "@sentry/react";

export type ErrorCategory =
  | "WalletError"
  | "NetworkError"
  | "ValidationError"
  | "RenderError"
  | "UnknownError";

/**
 * Classifies an error into structured operational categories.
 */
export function categorizeError(error: unknown): ErrorCategory {
  if (!error) return "UnknownError";
  const str = String(
    (error as { message?: string })?.message ??
      (error as { stack?: string })?.stack ??
      error,
  ).toLowerCase();

  if (
    str.includes("wallet") ||
    str.includes("freighter") ||
    str.includes("lobstr") ||
    str.includes("user rejected") ||
    str.includes("declined") ||
    str.includes("not signed")
  ) {
    return "WalletError";
  }

  if (
    str.includes("network") ||
    str.includes("fetch") ||
    str.includes("horizon") ||
    str.includes("rpc") ||
    str.includes("504") ||
    str.includes("503") ||
    str.includes("502") ||
    str.includes("timeout") ||
    str.includes("failed to fetch")
  ) {
    return "NetworkError";
  }

  if (
    str.includes("validation") ||
    str.includes("invalid") ||
    str.includes("parse") ||
    str.includes("schema") ||
    str.includes("zod")
  ) {
    return "ValidationError";
  }

  if (
    str.includes("minified react error") ||
    str.includes("render") ||
    str.includes("component") ||
    str.includes("element type is invalid")
  ) {
    return "RenderError";
  }

  return "UnknownError";
}

// Regex to detect Stellar secret keys (starts with S, 56 chars base32)
export const STELLAR_SECRET_REGEX = /\bS[A-Z2-7]{55}\b/g;
// Regex to detect Stellar public addresses (starts with G, 56 chars base32)
export const STELLAR_PUBLIC_REGEX = /\bG[A-Z2-7]{55}\b/g;
// Regex for 64-character hex strings (private keys or seed hashes)
export const HEX_KEY_REGEX = /\b[0-9a-fA-F]{64}\b/g;
// Regex for JWT tokens
export const JWT_REGEX = /\beyJ[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+\b/g;
// Regex for email addresses
export const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

const MAX_SANITIZE_DEPTH = 10;

/**
 * Diagnostic keys whose values are safe to keep (while still scrubbing any
 * embedded secrets/JWTs/emails/addresses).
 */
const SAFE_DIAGNOSTIC_KEYS = new Set([
  "txhash",
  "tx_hash",
  "transactionhash",
  "transaction_hash",
  "ledger",
  "ledgerseq",
  "ledger_seq",
  "ledgerhash",
  "ledger_hash",
  "escrowid",
  "escrow_id",
  "jobid",
  "job_id",
  "disputeid",
  "dispute_id",
  "route",
  "wallettype",
  "wallet_type",
  "error_category",
  "category",
  "status",
  "statuscode",
  "status_code",
  "method",
  "componentstack",
  "timestamp",
  "level",
  "environment",
  "release",
  "apibaseurl",
  "api_base_url",
]);

/** Keys that legitimately hold 64-char hex transaction or ledger hashes. */
const SAFE_HEX_HASH_KEYS = new Set([
  "txhash",
  "tx_hash",
  "transactionhash",
  "transaction_hash",
  "ledgerhash",
  "ledger_hash",
]);

const SENSITIVE_KEY_TOKENS = new Set([
  "secret",
  "private",
  "seed",
  "mnemonic",
  "password",
  "passwd",
  "token",
  "authorization",
  "cookie",
  "cookies",
  "credential",
  "credentials",
  "apikey",
  "email",
  "address",
  "stellaraddress",
  "ip",
  "key",
]);

function tokenizeKey(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase();
  if (SAFE_DIAGNOSTIC_KEYS.has(normalized)) return false;
  if (
    normalized === "set-cookie" ||
    normalized === "x-api-key" ||
    normalized === "x-auth-token" ||
    normalized === "ip_address"
  ) {
    return true;
  }
  const tokens = tokenizeKey(key);
  return tokens.some((t) => SENSITIVE_KEY_TOKENS.has(t));
}

export interface SanitizeTextOptions {
  /** Preserve 64-char hex strings (e.g. transaction hashes) while still scrubbing secrets/PII. */
  preserveHexHashes?: boolean;
}

/**
 * Strips secret keys, private keys, JWTs, emails, and Stellar addresses from text
 * before sending to monitoring.
 */
export function sanitizeSensitiveData(
  text: string,
  options: SanitizeTextOptions = {},
): string {
  if (!text || typeof text !== "string") return text;
  let result = text
    .replace(STELLAR_SECRET_REGEX, "[REDACTED_STELLAR_SECRET]")
    .replace(STELLAR_PUBLIC_REGEX, "[REDACTED_STELLAR_ADDRESS]")
    .replace(JWT_REGEX, "[REDACTED_JWT_TOKEN]")
    .replace(EMAIL_REGEX, "[REDACTED_EMAIL]");

  if (!options.preserveHexHashes) {
    result = result.replace(HEX_KEY_REGEX, "[REDACTED_PRIVATE_KEY]");
  }
  return result;
}

/**
 * Deeply sanitizes an object by scrubbing string fields and removing credential/PII keys,
 * with cycle detection and bounded recursion depth.
 */
export function sanitizeObject<T>(
  obj: T,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): T {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === "string") return sanitizeSensitiveData(obj) as unknown as T;
  if (typeof obj !== "object") return obj;

  if (depth > MAX_SANITIZE_DEPTH) {
    return "[MaxDepth]" as unknown as T;
  }

  if (seen.has(obj as object)) {
    return "[Circular]" as unknown as T;
  }
  seen.add(obj as object);

  try {
    if (Array.isArray(obj)) {
      return obj.map((item) => sanitizeObject(item, depth + 1, seen)) as unknown as T;
    }

    const res: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(obj)) {
      const normalized = key.toLowerCase();
      if (isSensitiveKey(key)) {
        if (typeof val === "string") {
          res[key] = "[REDACTED]";
        } else if (Array.isArray(val)) {
          res[key] = val.map(() => "[REDACTED]");
        } else if (val !== null && typeof val === "object") {
          res[key] = "[REDACTED]";
        } else {
          res[key] = val;
        }
      } else if (SAFE_HEX_HASH_KEYS.has(normalized) && typeof val === "string") {
        res[key] = sanitizeSensitiveData(val, { preserveHexHashes: true });
      } else {
        res[key] = sanitizeObject(val, depth + 1, seen);
      }
    }
    return res as unknown as T;
  } finally {
    seen.delete(obj as object);
  }
}

/**
 * Sanitizes all surfaces of a Sentry event before transmission (#536).
 */
export function sanitizeSentryEvent<T extends Sentry.ErrorEvent | Sentry.Event>(event: T): T {
  if (event.message) {
    event.message = sanitizeSensitiveData(event.message);
  }
  if (event.exception?.values) {
    for (const ex of event.exception.values) {
      if (ex.value) ex.value = sanitizeSensitiveData(ex.value);
      if (ex.stacktrace?.frames) {
        for (const frame of ex.stacktrace.frames) {
          if (frame.vars) {
            frame.vars = sanitizeObject(frame.vars);
          }
        }
      }
    }
  }
  if (event.breadcrumbs) {
    for (const b of event.breadcrumbs) {
      if (b.message) b.message = sanitizeSensitiveData(b.message);
      if (b.data) b.data = sanitizeObject(b.data);
    }
  }
  if (event.extra) {
    event.extra = sanitizeObject(event.extra);
  }
  if (event.contexts) {
    event.contexts = sanitizeObject(event.contexts);
  }
  if (event.tags) {
    event.tags = sanitizeObject(event.tags);
  }
  if (event.user) {
    event.user = sanitizeObject(event.user);
  }
  if (event.request) {
    const req = event.request;
    if (typeof req.url === "string") {
      req.url = sanitizeSensitiveData(req.url);
    }
    if (typeof req.query_string === "string") {
      req.query_string = sanitizeSensitiveData(req.query_string);
    } else if (req.query_string && typeof req.query_string === "object") {
      req.query_string = sanitizeObject(req.query_string);
    }
    if (req.headers) {
      req.headers = sanitizeObject(req.headers);
    }
    if (req.cookies) {
      req.cookies = sanitizeObject(req.cookies);
    }
    if (req.data !== undefined) {
      req.data = sanitizeObject(req.data);
    }
    if (req.env) {
      req.env = sanitizeObject(req.env);
    }
  }
  return event;
}

let sentryInitialized = false;

export function isSentryInitialized(): boolean {
  return sentryInitialized;
}

/**
 * Initializes Sentry if VITE_SENTRY_DSN is configured.
 * Safely no-ops and returns false if DSN is not set.
 */
export function initSentry(dsn: string | undefined = import.meta.env.VITE_SENTRY_DSN): boolean {
  if (!dsn || !dsn.trim()) {
    return false;
  }

  try {
    Sentry.init({
      dsn: dsn.trim(),
      environment: import.meta.env.MODE || "development",
      beforeSend(event) {
        return sanitizeSentryEvent(event);
      },
      beforeBreadcrumb(breadcrumb) {
        if (breadcrumb.message) {
          breadcrumb.message = sanitizeSensitiveData(breadcrumb.message);
        }
        if (breadcrumb.data) {
          breadcrumb.data = sanitizeObject(breadcrumb.data);
        }
        return breadcrumb;
      },
    });
    sentryInitialized = true;
    return true;
  } catch (err) {
    console.error("[monitoring] Failed to initialize Sentry:", err);
    return false;
  }
}

export interface ErrorContext {
  componentStack?: string | null;
  walletType?: string;
  route?: string;
  extra?: Record<string, unknown>;
}

/**
 * Captures an uncaught frontend exception, attaches structured categorization
 * and context tags, and forwards to Sentry (or safe fallback when disabled).
 */
export function captureFrontendError(error: Error, context: ErrorContext = {}): void {
  const category = categorizeError(error);
  const route =
    context.route ?? (typeof window !== "undefined" ? window.location.pathname : "");
  const walletType =
    context.walletType ??
    (typeof window !== "undefined" && (window as unknown as { freighter?: unknown }).freighter
      ? "freighter"
      : "unknown");

  const sanitizedMessage = sanitizeSensitiveData(error.message);
  const sanitizedStack = error.stack ? sanitizeSensitiveData(error.stack) : undefined;
  const sanitizedComponentStack = context.componentStack
    ? sanitizeSensitiveData(context.componentStack)
    : undefined;

  Sentry.withScope((scope) => {
    scope.setTag("error_category", category);
    scope.setTag("route", route);
    scope.setTag("wallet_type", walletType);

    if (sanitizedComponentStack) {
      scope.setExtra("componentStack", sanitizedComponentStack);
    }
    if (context.extra) {
      scope.setExtras(sanitizeObject(context.extra));
    }

    scope.addBreadcrumb({
      category: "error_boundary",
      message: sanitizedMessage,
      level: "error",
      data: {
        category,
        route,
        walletType,
      },
    });

    const errorToCapture = new Error(sanitizedMessage);
    errorToCapture.name = error.name;
    if (sanitizedStack) {
      errorToCapture.stack = sanitizedStack;
    }

    Sentry.captureException(errorToCapture);
  });
}
