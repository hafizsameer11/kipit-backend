import { createReadStream, existsSync, statSync } from "node:fs";
import path from "node:path";
import { Router } from "express";
import { asyncHandler, AppError } from "../lib/errors.js";
import { UPLOAD_ROOT } from "../services/uploads.js";
import { verifyMediaSignature } from "../lib/signed-media.js";

export const mediaRouter = Router();

const MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
};

function serveProtected(relativePath: string, req: { query: Record<string, unknown> }, res: import("express").Response) {
  if (!relativePath || relativePath.includes("..")) {
    throw new AppError(400, "Invalid path", "BAD_PATH");
  }

  const verified = verifyMediaSignature({
    relativePath,
    exp: typeof req.query.exp === "string" ? req.query.exp : undefined,
    sig: typeof req.query.sig === "string" ? req.query.sig : undefined,
  });
  if (!verified.ok) {
    throw new AppError(401, "Invalid or expired media link", "MEDIA_FORBIDDEN");
  }

  const absolute = path.resolve(UPLOAD_ROOT, relativePath);
  if (!absolute.startsWith(UPLOAD_ROOT) || !existsSync(absolute)) {
    throw new AppError(404, "File not found", "NOT_FOUND");
  }

  const st = statSync(absolute);
  if (!st.isFile()) throw new AppError(404, "File not found", "NOT_FOUND");

  const ext = path.extname(absolute).toLowerCase();
  res.setHeader("Content-Type", MIME[ext] || "application/octet-stream");
  res.setHeader("Content-Length", String(st.size));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  createReadStream(absolute).pipe(res);
}

/**
 * Short-lived signed access to KYC / support uploads.
 * Public /uploads/kyc and /uploads/support are blocked — use this instead.
 */
mediaRouter.get(
  "/kyc/:userId/:filename",
  asyncHandler(async (req, res) => {
    const relative = `kyc/${req.params.userId}/${req.params.filename}`;
    serveProtected(relative, req, res);
  }),
);

mediaRouter.get(
  "/support/:userId/:filename",
  asyncHandler(async (req, res) => {
    const relative = `support/${req.params.userId}/${req.params.filename}`;
    serveProtected(relative, req, res);
  }),
);
