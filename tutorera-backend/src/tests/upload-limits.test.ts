// T8: per-field size ceilings, field-aware MIME filter, safe multer errors, review-queue sync retry.
import { Request, Response } from "express";
import multer from "multer";
import { mkdtempSync, writeFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

jest.mock("../services/verification.service", () => ({ syncReviewQueueForProfile: jest.fn() }));

import { enforceFieldSizeLimits, FIELD_SIZE_LIMITS, uploadVerification } from "../middlewares/upload.middleware";
import errorHandler from "../middlewares/errorHandler";
import { syncReviewQueueWithRetry } from "../controllers/upload.controller";
import { syncReviewQueueForProfile } from "../services/verification.service";
import AuditLog from "../models/AuditLog.model";

const mockRes = () => {
  const res: Partial<Response> = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res as Response;
};
const tmpFile = (name: string) => { const p = join(mkdtempSync(join(tmpdir(), "t8-")), name); writeFileSync(p, "x"); return p; };

describe("T8: upload limits", () => {
  it("rejects an oversized ID image even though the shared instance allows 50 MB", () => {
    const cnic = { fieldname: "cnicFront", size: FIELD_SIZE_LIMITS.cnicFront + 1, path: tmpFile("a.jpg") } as Express.Multer.File;
    const video = { fieldname: "videoIntro", size: 40 * 1024 * 1024, path: tmpFile("v.mp4") } as Express.Multer.File;
    const res = mockRes(); const next = jest.fn();
    enforceFieldSizeLimits({ files: { cnicFront: [cnic], videoIntro: [video] } } as unknown as Request, res, next);
    expect(next).not.toHaveBeenCalled();
    expect((res.status as jest.Mock).mock.calls[0][0]).toBe(413);
    expect(existsSync(cnic.path)).toBe(false);
    expect(existsSync(video.path)).toBe(false); // every temp file is removed
  });

  it("lets a normal video and documents through", () => {
    const next = jest.fn();
    enforceFieldSizeLimits({ files: { videoIntro: [{ fieldname: "videoIntro", size: 40 * 1024 * 1024, path: "x" }], cnicBack: [{ fieldname: "cnicBack", size: 1000, path: "y" }] } } as unknown as Request, mockRes(), next);
    expect(next).toHaveBeenCalled();
  });

  it("maps multer errors to 413/400 and never leaks internals", () => {
    const res = mockRes();
    errorHandler(new multer.MulterError("LIMIT_FILE_SIZE", "cnicFront"), { id: "r", method: "POST", originalUrl: "/u" } as any, res, jest.fn());
    expect((res.status as jest.Mock).mock.calls[0][0]).toBe(413);
    const res2 = mockRes();
    errorHandler(new multer.MulterError("LIMIT_UNEXPECTED_FILE", "evil"), { id: "r", method: "POST", originalUrl: "/u" } as any, res2, jest.fn());
    expect((res2.status as jest.Mock).mock.calls[0][0]).toBe(400);
    expect(JSON.stringify((res2.json as jest.Mock).mock.calls[0][0])).not.toContain("evil");
  });

  it("filters MIME per field: no mp4 as an identity document, no PDF as a video", async () => {
    const run = (fieldname: string, mimetype: string) => new Promise<Error | null>((resolve) => {
      const filter = (uploadVerification as any).fileFilter as (r: any, f: any, cb: (e: Error | null, ok?: boolean) => void) => void;
      filter({}, { fieldname, mimetype }, (err) => resolve(err ?? null));
    });
    expect(await run("cnicFront", "video/mp4")).toBeInstanceOf(Error);
    expect(((await run("cnicFront", "video/mp4")) as any).statusCode).toBe(415);
    expect(await run("videoIntro", "application/pdf")).toBeInstanceOf(Error);
    expect(await run("cnicFront", "application/pdf")).toBeNull();
    expect(await run("videoIntro", "video/mp4")).toBeNull();
  });
});

describe("T8: review queue sync after upload", () => {
  const sync = syncReviewQueueForProfile as jest.Mock;
  beforeEach(() => sync.mockReset());

  it("retries transient failures", async () => {
    sync.mockRejectedValueOnce(new Error("blip")).mockResolvedValueOnce(undefined);
    expect(await syncReviewQueueWithRetry("507f1f77bcf86cd799439011", "507f1f77bcf86cd799439012")).toBe(true);
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it("records an audit entry when the queue cannot be synced", async () => {
    sync.mockRejectedValue(new Error("db down"));
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await syncReviewQueueWithRetry("507f1f77bcf86cd799439021", "507f1f77bcf86cd799439022")).toBe(false);
    expect(sync).toHaveBeenCalledTimes(3);
    expect(await AuditLog.countDocuments({ action: "review_queue_sync_failed", targetId: "507f1f77bcf86cd799439021" })).toBe(1);
  });
});
