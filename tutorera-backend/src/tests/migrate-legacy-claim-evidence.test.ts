// Operator migration: legacy public claim evidence -> private storage.
// Cloudinary helper, fetch and file-type detection are all mocked; only the
// in-memory MongoDB from tests/setup.ts is real.
import mongoose from "mongoose";
import User from "../models/User.model";
import GuaranteeClaim from "../models/GuaranteeClaim.model";
import { migrateLegacyClaimEvidence, parseArgs, MigrationDeps } from "../scripts/migrateLegacyClaimEvidence";
import { serializeClaim } from "../controllers/guaranteeClaim.controller";

const LEGACY_URL = "https://res.cloudinary.com/demo/image/upload/v1/tutorera/guarantee-evidence/old1.png";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

function response(body: Buffer, init: { status?: number; type?: string; length?: string } = {}) {
  return new Response(body, { status: init.status ?? 200, headers: { "content-type": init.type ?? "image/png", ...(init.length ? { "content-length": init.length } : {}) } });
}

function makeDeps(over: Partial<MigrationDeps> = {}) {
  const deps = {
    fetchFn: jest.fn(async () => response(PNG)),
    uploadPrivate: jest.fn(async () => ({ public_id: "tutorera/guarantee-evidence/new1", resource_type: "image", format: "png" })),
    lookupPrivate: jest.fn(async () => ({ bytes: PNG.length })),
    deletePublic: jest.fn(async () => "deleted" as const),
    detectType: jest.fn(async () => "image/png" as string | undefined),
    sleep: jest.fn(async () => undefined),
    now: () => new Date("2026-01-01T00:00:00Z"),
    ...over,
  };
  return deps as unknown as MigrationDeps & { [K in keyof typeof deps]: typeof deps[K] };
}

let n = 0;
async function makeClaim(attachments: Record<string, unknown>[]) {
  n += 1;
  const student = await User.create({ name: `s${n}`, email: `mig-s${n}@test.com`, password: "password123", role: "student", dateOfBirth: new Date("1995-01-01") });
  const tutor = await User.create({ name: `t${n}`, email: `mig-t${n}@test.com`, password: "password123", role: "tutor" });
  const booking = new mongoose.Types.ObjectId();
  return GuaranteeClaim.create({
    student: student._id, booking, tutor: tutor._id, reason: "no show", details: "x",
    evidence: { statement: "s".repeat(30), attachments },
  });
}
const legacy = (over: Record<string, unknown> = {}) => ({
  url: LEGACY_URL, key: "tutorera/guarantee-evidence/old1", fileName: "a.png", mimeType: "image/png", sizeBytes: PNG.length, ...over,
});
const reload = (id: unknown) => GuaranteeClaim.findById(id).lean();
const APPLY = { apply: true, deletePublicOriginal: false };

describe("migrateLegacyClaimEvidence", () => {
  it("dry run writes nothing and makes no network calls", async () => {
    const claim = await makeClaim([legacy()]);
    const before = JSON.stringify(await reload(claim._id));
    const deps = makeDeps();
    const report = await migrateLegacyClaimEvidence({ apply: false, deletePublicOriginal: false }, deps);
    expect(report.mode).toBe("dry-run");
    expect(report.counts.wouldMigrate).toBe(1);
    expect(deps.fetchFn).not.toHaveBeenCalled();
    expect(deps.uploadPrivate).not.toHaveBeenCalled();
    expect(deps.deletePublic).not.toHaveBeenCalled();
    expect(JSON.stringify(await reload(claim._id))).toBe(before);
  });

  it("apply migrates only after verification, in order, and keeps the original", async () => {
    const claim = await makeClaim([legacy()]);
    const order: string[] = [];
    const deps = makeDeps({
      fetchFn: jest.fn(async () => { order.push("download"); return response(PNG); }),
      uploadPrivate: jest.fn(async () => { order.push("upload"); return { public_id: "tutorera/guarantee-evidence/new1", resource_type: "image", format: "png" }; }),
      lookupPrivate: jest.fn(async () => { order.push("verify"); return { bytes: PNG.length }; }),
    });
    const report = await migrateLegacyClaimEvidence(APPLY, deps);
    expect(order).toEqual(["download", "upload", "verify"]);
    expect(report.counts.migrated).toBe(1);
    const a: any = (await reload(claim._id))!.evidence!.attachments[0];
    expect(a).toMatchObject({ private: true, key: "tutorera/guarantee-evidence/new1", resourceType: "image", format: "png", migratedFromKey: "tutorera/guarantee-evidence/old1" });
    expect(a.url).toBeUndefined();
    expect(a.migratedAt).toBeInstanceOf(Date);
    expect(deps.deletePublic).not.toHaveBeenCalled(); // delete flag is off by default
    // API serialisation: no url, not legacy, no internal bookkeeping
    const api = serializeClaim(await GuaranteeClaim.findById(claim._id)).evidence.attachments[0];
    expect(api.legacy).toBe(false);
    expect(api.url).toBeUndefined();
    expect(api.migratedFromKey).toBeUndefined();
  });

  it("is idempotent: a second run does nothing", async () => {
    await GuaranteeClaim.deleteMany({});
    await makeClaim([legacy()]);
    await migrateLegacyClaimEvidence(APPLY, makeDeps());
    const deps = makeDeps();
    const second = await migrateLegacyClaimEvidence(APPLY, deps);
    expect(second.attachmentsInspected).toBe(0);
    expect(deps.fetchFn).not.toHaveBeenCalled();
    expect(deps.uploadPrivate).not.toHaveBeenCalled();
  });

  it("skips attachments that are already private", async () => {
    await GuaranteeClaim.deleteMany({});
    const claim = await makeClaim([
      { private: true, key: "tutorera/guarantee-evidence/p1", resourceType: "image", format: "png", fileName: "p.png", mimeType: "image/png", sizeBytes: 5 },
      legacy(),
    ]);
    const deps = makeDeps();
    const report = await migrateLegacyClaimEvidence(APPLY, deps);
    expect(deps.fetchFn).toHaveBeenCalledTimes(1);
    expect(report.results.map((r) => r.index)).toEqual([1]);
    const atts: any[] = (await reload(claim._id))!.evidence!.attachments;
    expect(atts[0].key).toBe("tutorera/guarantee-evidence/p1");
    expect(atts[0].migratedAt).toBeUndefined();
  });

  const failures: Array<[string, Partial<MigrationDeps>, string]> = [
    ["download (404)", { fetchFn: jest.fn(async () => response(Buffer.alloc(0), { status: 404 })) }, "source_gone"],
    ["download (bad type)", { fetchFn: jest.fn(async () => response(PNG, { type: "text/html" })) }, "bad_content_type"],
    ["download (too large)", { fetchFn: jest.fn(async () => response(PNG, { length: String(9 * 1024 * 1024) })) }, "too_large"],
    ["download (bad signature)", { detectType: jest.fn(async () => undefined) }, "bad_file_signature"],
    ["upload", { uploadPrivate: jest.fn(async () => { throw new Error("boom"); }) }, "upload_failed"],
    ["verify (missing)", { lookupPrivate: jest.fn(async () => null) }, "verify_mismatch"],
    ["verify (size mismatch)", { lookupPrivate: jest.fn(async () => ({ bytes: 1 })) }, "verify_mismatch"],
    ["verify (error)", { lookupPrivate: jest.fn(async () => { throw new Error("boom"); }) }, "verify_failed"],
  ];
  it.each(failures)("failure at %s leaves DB and original untouched, even with the delete flag", async (_name, over, code) => {
    await GuaranteeClaim.deleteMany({});
    const claim = await makeClaim([legacy()]);
    const before = JSON.stringify(await reload(claim._id));
    const deps = makeDeps(over);
    const report = await migrateLegacyClaimEvidence({ apply: true, deletePublicOriginal: true }, deps);
    expect(report.counts.failed).toBe(1);
    expect(report.results[0].code).toBe(code);
    expect(deps.deletePublic).not.toHaveBeenCalled();
    expect(JSON.stringify(await reload(claim._id))).toBe(before);
  });

  it("retries rate limits with backoff", async () => {
    await GuaranteeClaim.deleteMany({});
    await makeClaim([legacy()]);
    const upload = jest.fn()
      .mockRejectedValueOnce({ http_code: 420 })
      .mockResolvedValueOnce({ public_id: "tutorera/guarantee-evidence/new1", resource_type: "image", format: "png" });
    const deps = makeDeps({ uploadPrivate: upload as any });
    const report = await migrateLegacyClaimEvidence(APPLY, deps);
    expect(report.counts.migrated).toBe(1);
    expect(deps.sleep).toHaveBeenCalledWith(1000);
  });

  it("DB conflict after upload reports the orphaned private key and deletes nothing", async () => {
    await GuaranteeClaim.deleteMany({});
    const claim = await makeClaim([legacy()]);
    const deps = makeDeps({
      lookupPrivate: jest.fn(async () => {
        // a concurrent change lands between verify and the DB update
        await GuaranteeClaim.updateOne({ _id: claim._id }, { $set: { "evidence.attachments.0.url": "https://res.cloudinary.com/demo/image/upload/v2/other.png" } });
        return { bytes: PNG.length };
      }),
    });
    const report = await migrateLegacyClaimEvidence({ apply: true, deletePublicOriginal: true }, deps);
    expect(report.results[0]).toMatchObject({ outcome: "failed", stage: "db", code: "db_update_conflict", orphanPrivateKey: "tutorera/guarantee-evidence/new1" });
    expect(deps.deletePublic).not.toHaveBeenCalled();
  });

  it("--delete-public-original deletes only after the DB update; a delete failure keeps the migration", async () => {
    await GuaranteeClaim.deleteMany({});
    const claim = await makeClaim([legacy()]);
    const deps = makeDeps({
      deletePublic: jest.fn(async () => {
        const stored: any = (await reload(claim._id))!.evidence!.attachments[0];
        expect(stored.private).toBe(true); // DB already updated when delete runs
        throw new Error("nope");
      }),
    });
    const report = await migrateLegacyClaimEvidence({ apply: true, deletePublicOriginal: true }, deps);
    expect(deps.deletePublic).toHaveBeenCalledWith("tutorera/guarantee-evidence/old1", "image");
    expect(report.results[0]).toMatchObject({ outcome: "migrated", deleteOriginal: "failed" });
  });

  it("respects --claim and --limit", async () => {
    await GuaranteeClaim.deleteMany({});
    const a = await makeClaim([legacy()]);
    await makeClaim([legacy()]);
    const only = await migrateLegacyClaimEvidence({ ...APPLY, claimId: String(a._id) }, makeDeps());
    expect(only.claimsScanned).toBe(1);
    await GuaranteeClaim.deleteMany({});
    await makeClaim([legacy()]); await makeClaim([legacy()]);
    expect((await migrateLegacyClaimEvidence({ apply: false, deletePublicOriginal: false, limit: 1 }, makeDeps())).claimsScanned).toBe(1);
  });

  it("report and result objects contain no URLs", async () => {
    await GuaranteeClaim.deleteMany({});
    await makeClaim([legacy(), legacy({ url: "https://evil.example/x.png", key: "k2" })]);
    const report = await migrateLegacyClaimEvidence(APPLY, makeDeps());
    const text = JSON.stringify(report);
    expect(text).not.toMatch(/https?:\/\//);
    expect(text).not.toContain("cloudinary.com");
    expect(report.results.find((r) => r.index === 1)).toMatchObject({ outcome: "failed", code: "unsupported_url" });
  });

  it("never fetches non-Cloudinary hosts", async () => {
    await GuaranteeClaim.deleteMany({});
    await makeClaim([legacy({ url: "http://169.254.169.254/latest" })]);
    const deps = makeDeps();
    await migrateLegacyClaimEvidence(APPLY, deps);
    expect(deps.fetchFn).not.toHaveBeenCalled();
  });
});

describe("parseArgs", () => {
  it("defaults to dry run with the delete flag off", () => {
    const o = parseArgs([]);
    expect(o).toMatchObject({ apply: false, deletePublicOriginal: false });
    expect(o.report).toMatch(/\.json$/);
  });
  it("parses flags and rejects unsafe combinations", () => {
    const id = new mongoose.Types.ObjectId().toString();
    expect(parseArgs(["--apply", "--limit", "5", "--claim", id, "--report", "r.json"])).toMatchObject({ apply: true, limit: 5, claimId: id, report: "r.json" });
    expect(() => parseArgs(["--delete-public-original"])).toThrow(/requires --apply/);
    expect(() => parseArgs(["--limit", "0"])).toThrow();
    expect(() => parseArgs(["--claim", "nope"])).toThrow();
    expect(() => parseArgs(["--bogus"])).toThrow();
  });
});
