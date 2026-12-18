/**
 * blobStorage.ts
 *
 * Out-of-line object storage abstraction for dispute evidence and milestone
 * deliverables (#535). Keeps large binary/base64 payloads out of PostgreSQL
 * while storing content-addressed metadata (key, byte size, SHA-256, MIME type).
 *
 * Backends:
 * - LocalFilesystemBlobStorage (default in dev/test; configurable via BLOB_LOCAL_DIR)
 * - InMemoryBlobStorage (for fast unit tests)
 * - S3CompatibleBlobStorage (configured via BLOB_STORAGE_BACKEND=s3 + BLOB_S3_ENDPOINT)
 */

import { createHash } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { Readable } from "node:stream";

export const BLOB_URI_PREFIX = "blob://";
export const MAX_DELIVERABLE_BYTES = 10 * 1024 * 1024; // 10 MiB

export interface StoredBlob {
  key: string;
  size: number;
  sha256: string;
  contentType: string;
}

export interface BlobStreamResult {
  stream: NodeJS.ReadableStream;
  size: number;
  contentType?: string;
}

export interface BlobStorage {
  put(key: string, data: Buffer, contentType: string): Promise<StoredBlob>;
  getStream(key: string): Promise<BlobStreamResult>;
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
}

/** Sanitize a storage key so path traversal is impossible. */
export function sanitizeBlobKey(key: string): string {
  const raw = key.replace(/^blob:\/\//, "");
  if (!raw || raw === "." || raw.split(/[\\/]/).includes("..")) {
    throw new Error(`Invalid blob key: ${key}`);
  }
  const cleaned = raw.replace(/[^a-zA-Z0-9._/-]/g, "_");
  const normalized = path.posix.normalize(cleaned).replace(/^\/+/, "");
  if (!normalized || normalized === "." || normalized.includes("..")) {
    throw new Error(`Invalid blob key: ${key}`);
  }
  return normalized;
}

export function toBlobUri(key: string): string {
  return `${BLOB_URI_PREFIX}${sanitizeBlobKey(key)}`;
}

export function fromBlobUri(uri: string | null | undefined): string | null {
  if (!uri || !uri.startsWith(BLOB_URI_PREFIX)) return null;
  return sanitizeBlobKey(uri.slice(BLOB_URI_PREFIX.length));
}

export function buildContentAddressedKey(prefix: string, data: Buffer): { key: string; sha256: string } {
  const sha256 = createHash("sha256").update(data).digest("hex");
  const safePrefix = sanitizeBlobKey(prefix);
  return { key: `${safePrefix}/${sha256}`, sha256 };
}

export class LocalFilesystemBlobStorage implements BlobStorage {
  constructor(private readonly rootDir: string) {}

  private resolvePath(key: string): string {
    const safeKey = sanitizeBlobKey(key);
    const resolved = path.resolve(this.rootDir, safeKey);
    const rootResolved = path.resolve(this.rootDir);
    if (!resolved.startsWith(`${rootResolved}${path.sep}`) && resolved !== rootResolved) {
      throw new Error("Blob path escapes storage root");
    }
    return resolved;
  }

  async put(key: string, data: Buffer, contentType: string): Promise<StoredBlob> {
    const safeKey = sanitizeBlobKey(key);
    const filePath = this.resolvePath(safeKey);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, data);
    await fs.writeFile(
      `${filePath}.meta.json`,
      JSON.stringify({ contentType, size: data.length }),
      "utf8",
    );
    const sha256 = createHash("sha256").update(data).digest("hex");
    return { key: safeKey, size: data.length, sha256, contentType };
  }

  async getStream(key: string): Promise<BlobStreamResult> {
    const filePath = this.resolvePath(key);
    const stat = await fs.stat(filePath);
    let contentType: string | undefined;
    try {
      const meta = JSON.parse(await fs.readFile(`${filePath}.meta.json`, "utf8")) as {
        contentType?: string;
      };
      contentType = meta.contentType;
    } catch {
      // Metadata sidecar is optional
    }
    return {
      stream: createReadStream(filePath),
      size: stat.size,
      contentType,
    };
  }

  async delete(key: string): Promise<void> {
    const filePath = this.resolvePath(key);
    await fs.rm(filePath, { force: true });
    await fs.rm(`${filePath}.meta.json`, { force: true });
  }

  async exists(key: string): Promise<boolean> {
    try {
      await fs.access(this.resolvePath(key));
      return true;
    } catch {
      return false;
    }
  }
}

export class InMemoryBlobStorage implements BlobStorage {
  private readonly blobs = new Map<string, { data: Buffer; contentType: string; sha256: string }>();

  async put(key: string, data: Buffer, contentType: string): Promise<StoredBlob> {
    const safeKey = sanitizeBlobKey(key);
    const sha256 = createHash("sha256").update(data).digest("hex");
    this.blobs.set(safeKey, { data: Buffer.from(data), contentType, sha256 });
    return { key: safeKey, size: data.length, sha256, contentType };
  }

  async getStream(key: string): Promise<BlobStreamResult> {
    const safeKey = sanitizeBlobKey(key);
    const entry = this.blobs.get(safeKey);
    if (!entry) throw new Error(`Blob not found: ${safeKey}`);
    return {
      stream: Readable.from(entry.data),
      size: entry.data.length,
      contentType: entry.contentType,
    };
  }

  async delete(key: string): Promise<void> {
    this.blobs.delete(sanitizeBlobKey(key));
  }

  async exists(key: string): Promise<boolean> {
    return this.blobs.has(sanitizeBlobKey(key));
  }

  size(): number {
    return this.blobs.size;
  }
}

/**
 * Minimal S3-compatible HTTP object store client (e.g. MinIO / R2 / S3 presigned
 * or internal gateway). Configured when BLOB_STORAGE_BACKEND=s3.
 */
export class S3CompatibleBlobStorage implements BlobStorage {
  constructor(
    private readonly endpoint: string,
    private readonly bucket: string,
    private readonly bearerToken?: string,
  ) {}

  private objectUrl(key: string): string {
    const safeKey = sanitizeBlobKey(key);
    const base = this.endpoint.replace(/\/+$/, "");
    return `${base}/${encodeURIComponent(this.bucket)}/${safeKey}`;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      ...(this.bearerToken ? { Authorization: `Bearer ${this.bearerToken}` } : {}),
      ...extra,
    };
  }

  async put(key: string, data: Buffer, contentType: string): Promise<StoredBlob> {
    const safeKey = sanitizeBlobKey(key);
    const res = await fetch(this.objectUrl(safeKey), {
      method: "PUT",
      headers: this.headers({ "Content-Type": contentType }),
      body: new Uint8Array(data),
    });
    if (!res.ok) {
      throw new Error(`Object storage PUT failed (HTTP ${res.status})`);
    }
    const sha256 = createHash("sha256").update(data).digest("hex");
    return { key: safeKey, size: data.length, sha256, contentType };
  }

  async getStream(key: string): Promise<BlobStreamResult> {
    const res = await fetch(this.objectUrl(key), { headers: this.headers() });
    if (!res.ok || !res.body) {
      throw new Error(`Object storage GET failed (HTTP ${res.status})`);
    }
    const len = Number(res.headers.get("content-length") ?? "0");
    return {
      stream: Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream),
      size: Number.isFinite(len) ? len : 0,
      contentType: res.headers.get("content-type") ?? undefined,
    };
  }

  async delete(key: string): Promise<void> {
    const res = await fetch(this.objectUrl(key), {
      method: "DELETE",
      headers: this.headers(),
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`Object storage DELETE failed (HTTP ${res.status})`);
    }
  }

  async exists(key: string): Promise<boolean> {
    const res = await fetch(this.objectUrl(key), {
      method: "HEAD",
      headers: this.headers(),
    });
    return res.ok;
  }
}

export function createBlobStorageFromEnv(env: NodeJS.ProcessEnv = process.env): BlobStorage {
  if (env.BLOB_STORAGE_BACKEND === "s3" && env.BLOB_S3_ENDPOINT && env.BLOB_S3_BUCKET) {
    return new S3CompatibleBlobStorage(
      env.BLOB_S3_ENDPOINT,
      env.BLOB_S3_BUCKET,
      env.BLOB_S3_TOKEN,
    );
  }
  const localDir = env.BLOB_LOCAL_DIR || path.join(os.tmpdir(), "wpay-freelance-blobs");
  return new LocalFilesystemBlobStorage(localDir);
}

let activeBlobStorage: BlobStorage = createBlobStorageFromEnv();

export function getBlobStorage(): BlobStorage {
  return activeBlobStorage;
}

export function setBlobStorage(storage: BlobStorage): void {
  activeBlobStorage = storage;
}
