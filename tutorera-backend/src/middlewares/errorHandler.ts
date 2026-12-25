import { Request, Response, NextFunction } from "express";
import multer from "multer";
import logger from "../config/logger";
import { reportError } from "../config/errorReporting";

const errorHandler = (
  err: Error & { statusCode?: number; name?: string; code?: number; path?: string },
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  const isMalformedDatabaseId = err.name === "CastError";
  const isDuplicateKey = err.name === "MongoServerError" && err.code === 11000;
  const isValidationError = err.name === "ValidationError";
  // Upload limit violations are client errors with safe, fixed messages (not 500s).
  if (err instanceof multer.MulterError) {
    const tooLarge = (err as unknown as { code: string }).code === "LIMIT_FILE_SIZE";
    res.status(tooLarge ? 413 : 400).json({
      success: false,
      code: tooLarge ? "FILE_TOO_LARGE" : "INVALID_UPLOAD",
      message: tooLarge ? "The uploaded file is too large." : "The upload request was not valid. Check the files and try again.",
    });
    return;
  }
  const statusCode = err.statusCode || (isMalformedDatabaseId || isValidationError ? 400 : isDuplicateKey ? 409 : 500);

  // Always log the full error server-side, including stack trace, for debugging.
  // requestId ties this line to every other log line from the same request
  // (see middlewares/requestId.ts) so a single grep shows the full story.
  logger.error(
    {
      requestId: req.id,
      method: req.method,
      url: req.originalUrl,
      statusCode,
      err,
    },
    err.message
  );

  // Unexpected failures only: 4xx/validation errors are expected noise.
  if (statusCode >= 500) {
    reportError(err, { requestId: req.id === undefined ? undefined : String(req.id), method: req.method, path: req.originalUrl?.split("?")[0], statusCode });
  }

  // Only trust err.message when the error was deliberately thrown with a known
  // statusCode (i.e. our own code intentionally raised it, like a 400/403/404
  // with a safe, user-facing message). Genuine unexpected errors (statusCode
  // missing, meaning a bug or infrastructure failure) get a generic message
  // instead, so we never leak DB connection strings, file paths, or other
  // internal details to the client.
  const isKnownOperationalError = !!err.statusCode || isMalformedDatabaseId || isDuplicateKey || isValidationError;
  const operationalMessage = isMalformedDatabaseId
    ? `Invalid ${err.path || "resource identifier"}.`
    : isDuplicateKey
      ? "A record with these details already exists."
      : err.message;

  res.status(statusCode).json({
    success: false,
    message: isKnownOperationalError
      ? operationalMessage
      : "Something went wrong. Please try again later.",
  });
};

export default errorHandler;
