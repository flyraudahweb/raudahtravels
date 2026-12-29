import type { ErrorRequestHandler } from "express";
import { logger } from "../lib/logger";

export const apiError: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status =
    err instanceof URIError
      ? 400
      : typeof err?.status === "number" && err.status >= 400 && err.status < 600
        ? err.status
        : typeof err?.statusCode === "number" && err.statusCode >= 400 && err.statusCode < 600
          ? err.statusCode
          : 500;
  if (status >= 500) {
    // Database exceptions embed bound passport and contact data in their
    // message and stack. Only log server-owned routing and correlation fields.
    logger.error(
      { requestId: req.id, method: req.method, route: req.route?.path, status },
      "Unhandled API error",
    );
  }
  const message =
    status === 413
      ? "Request body is too large"
      : status === 415
        ? "Unsupported request encoding"
        : status === 400 && (err?.type === "entity.parse.failed" || err instanceof SyntaxError)
          ? "Malformed JSON request body"
          : status >= 500
            ? "An unexpected server error occurred. Please try again."
            : err?.message || "Request failed";
  return res.status(status).json({ error: message });
};
