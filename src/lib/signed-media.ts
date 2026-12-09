import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "./env.js";

const PROTECTED_NAMESPACES = new Set(["kyc", "support"]);

function signingSecret() {
  return env.JWT_ACCESS_SECRET;
}

/** Relative path under uploads/, e.g. `kyc/<userId>/<file>`. */
export function uploadsRelativePathFromUrl(value: string): string | null {
  const v = value.trim();
  if (!v) return null;
  try {
    const pathname = /^https?:\/\//i.test(v) ? new URL(v).pathname : v;
    const mediaIdx = pathname.indexOf("/v1/media/");
    if (mediaIdx !== -1) {
      return decodeURIComponent(pathname.slice(mediaIdx + "/v1/media/".length).replace(/^\/+/, ""));
    }
    const marker = "/uploads/";
    const idx = pathname.indexOf(marker);
    if (idx !== -1) {
      return decodeURIComponent(pathname.slice(idx + marker.length).replace(/^\/+/, ""));
    }
  } catch {
    return null;
  }
  if (v.startsWith("/uploads/")) return v.slice("/uploads/".length).replace(/^\/+/, "");
  if (v.startsWith("uploads/")) return v.slice("uploads/".length).replace(/^\/+/, "");
  // Already relative kyc|support|product/...
  if (/^(kyc|support|product)\//.test(v)) return v.replace(/^\/+/, "");
  return null;
}

export function isProtectedUploadPath(relativePath: string): boolean {
  const ns = relativePath.split("/")[0];
  return Boolean(ns && PROTECTED_NAMESPACES.has(ns));
}

/** Strip signed media / public uploads URL down to durable storage URL for DB. */
export function canonicalizeStoredUploadUrl(value: string): string {
  const relative = uploadsRelativePathFromUrl(value);
  if (!relative) return value.trim();
  return `${env.APP_BASE_URL.replace(/\/$/, "")}/uploads/${relative}`;
}

function signPayload(relativePath: string, exp: number): string {
  return createHmac("sha256", signingSecret())
    .update(`${relativePath}:${exp}`)
    .digest("base64url");
}

/**
 * Issue a short-lived URL that streams the file via GET /v1/media/...
 * Non-protected (e.g. product) URLs are returned unchanged.
 */
export function signUploadUrl(
  storedUrl: string | null | undefined,
  ttlSec = 10 * 60,
): string | null {
  if (!storedUrl?.trim()) return null;
  const relative = uploadsRelativePathFromUrl(storedUrl);
  if (!relative) return storedUrl.trim();
  if (!isProtectedUploadPath(relative)) return storedUrl.trim();

  const exp = Math.floor(Date.now() / 1000) + Math.max(30, ttlSec);
  const sig = signPayload(relative, exp);
  const base = env.APP_BASE_URL.replace(/\/$/, "");
  const segments = relative.split("/").map(encodeURIComponent).join("/");
  return `${base}/v1/media/${segments}?exp=${exp}&sig=${encodeURIComponent(sig)}`;
}

export function verifyMediaSignature(input: {
  relativePath: string;
  exp: string | undefined;
  sig: string | undefined;
}): { ok: true } | { ok: false; reason: string } {
  if (!isProtectedUploadPath(input.relativePath)) {
    return { ok: false, reason: "NOT_PROTECTED" };
  }
  const exp = Number(input.exp);
  if (!Number.isFinite(exp) || exp <= 0) return { ok: false, reason: "BAD_EXP" };
  if (exp < Math.floor(Date.now() / 1000)) return { ok: false, reason: "EXPIRED" };
  if (!input.sig) return { ok: false, reason: "MISSING_SIG" };

  const expected = signPayload(input.relativePath, exp);
  const a = Buffer.from(expected);
  const b = Buffer.from(input.sig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: "BAD_SIG" };
  }
  return { ok: true };
}
