/// <reference types="node" />
// Moves LEGACY guarantee-claim evidence (public Cloudinary assets whose permanent
// `url` is stored on the claim) to private ("authenticated") storage.
//
// Operator-run. DRY RUN by default: reads the DB, prints counts, writes nothing and
// makes no network calls to Cloudinary. See docs/runbooks/migrate-legacy-claim-evidence.md.
//
//   npx ts-node src/scripts/migrateLegacyClaimEvidence.ts                      # dry run
//   npx ts-node src/scripts/migrateLegacyClaimEvidence.ts --apply --limit 20   # migrate a batch
//   npx ts-node src/scripts/migrateLegacyClaimEvidence.ts --apply --claim <id>
//   ... --apply --delete-public-original   # ONLY after verifying a migrated batch
//
// Per attachment, strictly in this order; any failure stops that attachment and
// leaves the DB record and the public original untouched:
//   1 download the public asset and validate size/type   2 re-upload as private
//   3 verify the private asset exists (size matches)     4 update the DB record
//   5 (only with --delete-public-original, only after 4 succeeded) delete the original
//
// Only legacy `evidence.attachments[].url` ever held file URLs. The older minimal
// claim shape (reason/details) never had a file field (see GuaranteeClaim history),
// so there is nothing else to migrate. Free-text links a student typed into
// reason/details/statement are NOT touched.
//
// Logs and the report never contain URLs or signed URLs: claim id, attachment
// index and outcome codes only.
import "dotenv/config";
import { writeFileSync } from "node:fs";
import mongoose from "mongoose";
import GuaranteeClaim from "../models/GuaranteeClaim.model";

// Mirrors the upload rules in controllers/guaranteeClaim.controller.ts.
export const EVIDENCE_MIME_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"];
export const MAX_EVIDENCE_BYTES = 8 * 1024 * 1024;
export const EVIDENCE_FOLDER = "tutorera/guarantee-evidence";
export const CONCURRENCY = 2;
const MAX_ATTEMPTS = 4;

type ResourceType = "image" | "raw" | "video";

export interface UploadResult { public_id: string; resource_type: string; format?: string; bytes?: number }

export interface MigrationDeps {
  fetchFn: (url: string) => Promise<Response>;
  /** Re-upload as private ("authenticated"). */
  uploadPrivate: (buffer: Buffer) => Promise<UploadResult>;
  /** Resolve with the stored byte size of the private asset, or null when it does not exist. */
  lookupPrivate: (publicId: string, resourceType: ResourceType) => Promise<{ bytes: number } | null>;
  /** Delete the public original. Resolve "deleted" | "not_found". */
  deletePublic: (publicId: string, resourceType: ResourceType) => Promise<"deleted" | "not_found">;
  detectType: (buffer: Buffer) => Promise<string | undefined>;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
}

export interface MigrationOptions {
  apply: boolean;
  limit?: number;
  claimId?: string;
  deletePublicOriginal: boolean;
}

export type DeleteOutcome = "not_requested" | "deleted" | "already_gone" | "failed";
export interface AttachmentResult {
  claimId: string;
  index: number;
  outcome: "migrated" | "skipped" | "failed" | "would_migrate";
  /** Machine code only: never a URL or provider message. */
  code?: string;
  stage?: "validate" | "download" | "upload" | "verify" | "db";
  deleteOriginal?: DeleteOutcome;
  /** Private asset left behind when the DB update failed after upload (an id, not a URL). */
  orphanPrivateKey?: string;
}
export interface MigrationReport {
  mode: "dry-run" | "apply";
  deletePublicOriginal: boolean;
  claimsScanned: number;
  attachmentsInspected: number;
  counts: { migrated: number; wouldMigrate: number; skipped: number; failed: number };
  results: AttachmentResult[];
}

class StageError extends Error {
  constructor(public stage: NonNullable<AttachmentResult["stage"]>, public code: string, public orphanPrivateKey?: string) {
    super(code);
  }
}

const isRetryable = (error: unknown): boolean => {
  const e = error as { http_code?: number; status?: number; code?: string; retryable?: boolean; error?: { http_code?: number } };
  const status = e?.http_code ?? e?.error?.http_code ?? e?.status;
  if (e?.retryable) return true;
  if (status === 420 || status === 429 || (typeof status === "number" && status >= 500)) return true;
  return ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET"].includes(String(e?.code));
};

export async function withRetry<T>(fn: () => Promise<T>, sleep: MigrationDeps["sleep"]): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS || !isRetryable(error)) throw error;
      await sleep(1000 * 2 ** (attempt - 1));
    }
  }
}

// Legacy attachments do not store resourceType; it is the path segment of the
// Cloudinary delivery URL (/<cloud>/<image|raw|video>/upload/...). The URL is
// parsed in memory only and never logged.
export function parseLegacyUrl(url: string): { resourceType: ResourceType } | null {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== "https:" || parsed.hostname !== "res.cloudinary.com") return null;
  const match = parsed.pathname.match(/^\/[^/]+\/(image|raw|video)\/upload\//);
  return match ? { resourceType: match[1] as ResourceType } : null;
}

async function readLimited(res: Response): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > MAX_EVIDENCE_BYTES) throw new StageError("validate", "too_large");
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_EVIDENCE_BYTES) throw new StageError("validate", "too_large");
    return buf;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_EVIDENCE_BYTES) { await reader.cancel().catch(() => undefined); throw new StageError("validate", "too_large"); }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function migrateOne(
  claimId: string,
  index: number,
  attachment: { url?: string; key: string },
  opts: MigrationOptions,
  deps: MigrationDeps,
): Promise<AttachmentResult> {
  const base = { claimId, index };
  try {
    const legacy = parseLegacyUrl(attachment.url as string);
    if (!legacy) throw new StageError("validate", "unsupported_url");

    // 1. download + validate
    const res = await withRetry(async () => {
      const r = await deps.fetchFn(attachment.url as string);
      if (r.status === 404 || r.status === 410) throw new StageError("download", "source_gone");
      if (!r.ok) throw Object.assign(new Error("http"), { status: r.status });
      return r;
    }, deps.sleep).catch((error) => {
      if (error instanceof StageError) throw error;
      throw new StageError("download", "download_failed");
    });
    const headerType = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!EVIDENCE_MIME_TYPES.includes(headerType)) throw new StageError("validate", "bad_content_type");
    const buffer = await readLimited(res);
    if (buffer.length === 0) throw new StageError("validate", "empty");
    const detected = await deps.detectType(buffer);
    if (!detected || !EVIDENCE_MIME_TYPES.includes(detected)) throw new StageError("validate", "bad_file_signature");

    // 2. re-upload as private
    const uploaded = await withRetry(() => deps.uploadPrivate(buffer), deps.sleep).catch(() => {
      throw new StageError("upload", "upload_failed");
    });
    const newKey = uploaded.public_id;
    const newType = (uploaded.resource_type as ResourceType) || "image";

    // 3. verify the private asset really exists with the same size
    const found = await withRetry(() => deps.lookupPrivate(newKey, newType), deps.sleep).catch(() => {
      throw new StageError("verify", "verify_failed", newKey);
    });
    if (!found || found.bytes !== buffer.length) throw new StageError("verify", "verify_mismatch", newKey);

    // 4. update the DB record only now; guarded so a concurrent change is never overwritten
    const update = await GuaranteeClaim.updateOne(
      {
        _id: claimId,
        evidence: { $exists: true },
        "evidence.attachments": { $elemMatch: { key: attachment.key, url: attachment.url, private: { $ne: true } } },
      },
      {
        $set: {
          "evidence.attachments.$.key": newKey,
          "evidence.attachments.$.private": true,
          "evidence.attachments.$.resourceType": newType,
          "evidence.attachments.$.format": uploaded.format || "",
          "evidence.attachments.$.migratedFromKey": attachment.key,
          "evidence.attachments.$.migratedAt": deps.now(),
        },
        $unset: { "evidence.attachments.$.url": "" },
      },
    ).catch(() => { throw new StageError("db", "db_update_failed", newKey); });
    if (update.modifiedCount !== 1) throw new StageError("db", "db_update_conflict", newKey);

    // 5. optional, only after a successful DB update
    let deleteOriginal: DeleteOutcome = "not_requested";
    if (opts.deletePublicOriginal) {
      deleteOriginal = await withRetry(() => deps.deletePublic(attachment.key, legacy.resourceType), deps.sleep)
        .then((r): DeleteOutcome => (r === "deleted" ? "deleted" : "already_gone"))
        .catch((): DeleteOutcome => "failed");
    }
    return { ...base, outcome: "migrated", deleteOriginal };
  } catch (error) {
    if (error instanceof StageError) {
      return { ...base, outcome: "failed", stage: error.stage, code: error.code, ...(error.orphanPrivateKey ? { orphanPrivateKey: error.orphanPrivateKey } : {}) };
    }
    return { ...base, outcome: "failed", code: "unexpected" };
  }
}

export async function migrateLegacyClaimEvidence(opts: MigrationOptions, deps: MigrationDeps): Promise<MigrationReport> {
  const filter: Record<string, unknown> = {
    "evidence.attachments": { $elemMatch: { private: { $ne: true } } },
  };
  if (opts.claimId) filter._id = opts.claimId;
  let query = GuaranteeClaim.find(filter).select("evidence.attachments").sort({ _id: 1 });
  if (opts.limit) query = query.limit(opts.limit);
  const claims = await query.lean();

  const results: AttachmentResult[] = [];
  const tasks: Array<() => Promise<void>> = [];
  let inspected = 0;
  for (const claim of claims) {
    const claimId = String(claim._id);
    (claim.evidence?.attachments || []).forEach((attachment, index) => {
      inspected += 1;
      if (attachment.private === true) return; // idempotent: already migrated / born private
      if (!attachment.url) {
        results.push({ claimId, index, outcome: "skipped", code: "no_url" });
        return;
      }
      if (!opts.apply) {
        results.push({ claimId, index, outcome: parseLegacyUrl(attachment.url) ? "would_migrate" : "failed", ...(parseLegacyUrl(attachment.url) ? {} : { stage: "validate" as const, code: "unsupported_url" }) });
        return;
      }
      tasks.push(async () => { results.push(await migrateOne(claimId, index, attachment, opts, deps)); });
    });
  }

  // Concurrency limit: CONCURRENCY workers draining one queue.
  let next = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < tasks.length) { const task = tasks[next]; next += 1; await task(); }
  }));

  results.sort((a, b) => (a.claimId === b.claimId ? a.index - b.index : a.claimId < b.claimId ? -1 : 1));
  const count = (o: AttachmentResult["outcome"]) => results.filter((r) => r.outcome === o).length;
  return {
    mode: opts.apply ? "apply" : "dry-run",
    deletePublicOriginal: opts.apply && opts.deletePublicOriginal,
    claimsScanned: claims.length,
    attachmentsInspected: inspected,
    counts: { migrated: count("migrated"), wouldMigrate: count("would_migrate"), skipped: count("skipped"), failed: count("failed") },
    results,
  };
}

export function parseArgs(argv: string[]): MigrationOptions & { report: string } {
  const opts: MigrationOptions & { report: string } = { apply: false, deletePublicOriginal: false, report: `legacy-claim-evidence-report-${Date.now()}.json` };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => { const v = argv[i + 1]; if (!v || v.startsWith("--")) throw new Error(`${arg} requires a value`); i += 1; return v; };
    if (arg === "--apply") opts.apply = true;
    else if (arg === "--delete-public-original") opts.deletePublicOriginal = true;
    else if (arg === "--limit") { const n = Number(value()); if (!Number.isInteger(n) || n < 1) throw new Error("--limit must be a positive integer"); opts.limit = n; }
    else if (arg === "--claim") { const id = value(); if (!mongoose.isValidObjectId(id)) throw new Error("--claim must be a valid ObjectId"); opts.claimId = id; }
    else if (arg === "--report") opts.report = value();
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (opts.deletePublicOriginal && !opts.apply) throw new Error("--delete-public-original requires --apply");
  return opts;
}

async function buildRealDeps(): Promise<MigrationDeps> {
  // Imported lazily so tests (and dry runs) never touch Cloudinary configuration.
  const { uploadToCloudinary } = await import("../utils/uploadToCloudinary");
  const { default: cloudinary } = await import("../config/cloudinary");
  const { verifyFileSignature } = await import("../middlewares/upload.middleware");
  return {
    fetchFn: (url) => fetch(url, { redirect: "follow", signal: AbortSignal.timeout(30000) }),
    uploadPrivate: (buffer) => uploadToCloudinary(buffer, EVIDENCE_FOLDER, "auto", true),
    lookupPrivate: async (publicId, resourceType) => {
      try {
        const r = await cloudinary.api.resource(publicId, { resource_type: resourceType, type: "authenticated" });
        return { bytes: Number(r.bytes) };
      } catch (error) {
        if ((error as { http_code?: number })?.http_code === 404) return null;
        throw error;
      }
    },
    deletePublic: async (publicId, resourceType) => {
      const r = await cloudinary.uploader.destroy(publicId, { resource_type: resourceType, type: "upload", invalidate: true });
      return r.result === "ok" ? "deleted" : "not_found";
    },
    detectType: async (buffer) => (await verifyFileSignature(buffer, EVIDENCE_MIME_TYPES)).detectedType,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => new Date(),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!process.env.MONGO_URI) throw new Error("MONGO_URI is required");
  // Same pool/timeout conventions as src/config/db.ts.
  await mongoose.connect(process.env.MONGO_URI, {
    maxPoolSize: Math.max(1, parseInt(process.env.MONGO_MAX_POOL_SIZE || "10", 10)),
    minPoolSize: 1,
    serverSelectionTimeoutMS: 10000,
    connectTimeoutMS: 10000,
    socketTimeoutMS: 45000,
    autoIndex: false,
    autoCreate: false,
  });
  try {
    const report = await migrateLegacyClaimEvidence(opts, await buildRealDeps());
    if (opts.apply) {
      writeFileSync(opts.report, JSON.stringify(report, null, 2));
      console.log(`Report written to ${opts.report}`);
    } else {
      console.log("DRY RUN: nothing was written. Re-run with --apply to migrate.");
    }
    console.log(JSON.stringify({ mode: report.mode, claimsScanned: report.claimsScanned, attachmentsInspected: report.attachmentsInspected, counts: report.counts }, null, 2));
    if (!opts.apply) {
      for (const r of report.results) console.log(`claim=${r.claimId} attachment=${r.index} ${r.outcome}${r.code ? ` (${r.code})` : ""}`);
    }
    if (report.counts.failed > 0) process.exitCode = 2;
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "Migration failed");
    process.exit(1);
  });
}
