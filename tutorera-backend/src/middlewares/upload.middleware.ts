import multer from "multer";
import { Request, Response, NextFunction } from "express";
import * as FileType from "file-type";
import { tmpdir } from "os";
import { join } from "path";
import { mkdirSync, mkdtempSync, unlinkSync } from "fs";

const uploadsDir = mkdtempSync(join(tmpdir(), "tutorera-uploads-"));
mkdirSync(uploadsDir, { recursive: true });

const storage = multer.diskStorage({
  destination: uploadsDir,
  filename: (_req, file, cb) => {
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
    cb(null, `${Date.now()}-${safeName}`);
  },
});

const IMAGE_MIMES = ["image/jpeg", "image/jpg", "image/png", "image/webp"];
const DOCUMENT_MIMES = [...IMAGE_MIMES, "application/pdf"];
const VIDEO_MIMES = ["video/mp4"];

/** Declared MIME types accepted per form field. Unlisted fields fall back to images + PDF + mp4. */
const MIMES_BY_FIELD: Record<string, string[]> = {
  avatar: IMAGE_MIMES, coverImage: IMAGE_MIMES,
  videoIntro: VIDEO_MIMES,
  cnicFront: DOCUMENT_MIMES, cnicBack: DOCUMENT_MIMES, degree: DOCUMENT_MIMES, degreeDoc: DOCUMENT_MIMES,
  policeCertificate: DOCUMENT_MIMES, evidence: DOCUMENT_MIMES, file: DOCUMENT_MIMES,
};

const MB = 1024 * 1024;
/** Per-field size ceilings (bytes). Multer enforces one limit per instance, so the combined
 *  verification routes use the largest and enforceFieldSizeLimits applies these afterwards. */
export const FIELD_SIZE_LIMITS: Record<string, number> = {
  avatar: 2 * MB, coverImage: 5 * MB, videoIntro: 50 * MB,
  cnicFront: 8 * MB, cnicBack: 8 * MB, degree: 8 * MB, degreeDoc: 8 * MB,
  policeCertificate: 8 * MB, evidence: 8 * MB, file: 8 * MB,
};

export class UploadValidationError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 415) {
    super(message);
    this.name = "UploadValidationError";
    this.statusCode = statusCode;
  }
}

const fileFilter = (
  req: Request,
  file: Express.Multer.File,
  cb: multer.FileFilterCallback
) => {
  const allowed = MIMES_BY_FIELD[file.fieldname] ?? [...DOCUMENT_MIMES, ...VIDEO_MIMES];
  if (allowed.includes(file.mimetype)) {
    cb(null, true);
  } else {
    // Carries a statusCode so the global error handler returns it instead of a generic 500.
    cb(new UploadValidationError("This file type is not allowed for the selected upload field. Use JPG, PNG or WebP images, PDFs, or MP4 video where video is requested."));
  }
};

// Request-shape limits: a verification request has at most a handful of files and short text fields.
const baseLimits = { files: 6, fields: 30, parts: 40, fieldSize: 64 * 1024, fieldNameSize: 100 } as const;

/**
 * Run after a multer instance: rejects (413) any file above its own field's ceiling and removes
 * every temp file, so an oversized ID image cannot ride in under the 50 MB video limit.
 */
export const enforceFieldSizeLimits = (req: Request, res: Response, next: NextFunction): void => {
  const files: Express.Multer.File[] = [];
  if (Array.isArray(req.files)) files.push(...req.files);
  else if (req.files) Object.values(req.files).forEach((list) => files.push(...list));
  if (req.file) files.push(req.file);
  const tooBig = files.find((f) => f.size > (FIELD_SIZE_LIMITS[f.fieldname] ?? 8 * MB));
  if (!tooBig) { next(); return; }
  for (const f of files) { try { unlinkSync(f.path); } catch { /* best-effort cleanup */ } }
  const limitMb = Math.round((FIELD_SIZE_LIMITS[tooBig.fieldname] ?? 8 * MB) / MB);
  res.status(413).json({ success: false, code: "FILE_TOO_LARGE", message: `The file for "${tooBig.fieldname}" is too large. The limit is ${limitMb} MB.` });
};

// Separate multer instances per use case — different size limits for different content
export const uploadAvatar = multer({
  storage,
  fileFilter,
  limits: { ...baseLimits, files: 1, fileSize: 2 * 1024 * 1024 }, // 2MB — avatars don't need to be huge
});

export const uploadDocument = multer({
  storage,
  fileFilter,
  limits: { ...baseLimits, files: 1, fileSize: 8 * 1024 * 1024 }, // 8MB — CNIC/degree scans, especially PDFs
});

export const uploadVideo = multer({
  storage,
  fileFilter,
  limits: { ...baseLimits, files: 1, fileSize: 50 * 1024 * 1024 }, // 50MB — video intros need real headroom
});

export const uploadImage = multer({
  storage,
  fileFilter,
  limits: { ...baseLimits, files: 1, fileSize: 5 * 1024 * 1024 }, // 5MB — general-purpose image uploads (e.g. blog cover images)
});

// For the combined verification route (cnic + degree + videoIntro in one request),
// multer needs one instance whose limit covers the largest file among the fields.
export const uploadVerification = multer({
  storage,
  fileFilter,
  limits: { ...baseLimits, fileSize: 50 * 1024 * 1024 },
});

// Real content verification — checks actual file bytes, not the client-supplied mimetype header
export const verifyFileSignature = async (
  buffer: Buffer,
  expectedTypes: string[]
): Promise<{ valid: boolean; detectedType?: string }> => {
  const detected = await FileType.fromBuffer(buffer)
  if (!detected) {
    // Some valid small text-based files (rare here) may not be detectable by magic bytes;
    // for our allowed set (images/pdf/mp4) this should always resolve if the file is genuine.
    return { valid: false };
  }
  return { valid: expectedTypes.includes(detected.mime), detectedType: detected.mime };
};