import { createHash, randomBytes } from "node:crypto";
import jwt from "jsonwebtoken";
import { env } from "../../../lib/env.js";
import type { RmbnTokenResponse } from "./types.js";

const ACCESS_TTL_SEC = 3600;
const REFRESH_TTL_SEC = 60 * 60 * 24 * 30;
const ISSUER = "kipit-rmbn-webhook";
const AUDIENCE = "rmbn-webhook";

type AccessClaims = {
  typ: "access";
  cid: string;
  scope: string;
};

type RefreshClaims = {
  typ: "refresh";
  cid: string;
  jti: string;
};

function webhookAuthConfigured() {
  return Boolean(
    env.RMBN_WEBHOOK_CLIENT_ID?.trim() && env.RMBN_WEBHOOK_CLIENT_SECRET?.trim(),
  );
}

function signingSecret() {
  // Prefer dedicated secret; fall back to webhook client secret so one pair is enough.
  const dedicated = env.RMBN_WEBHOOK_TOKEN_SECRET?.trim();
  if (dedicated) return dedicated;
  return env.RMBN_WEBHOOK_CLIENT_SECRET;
}

function credentialsMatch(clientId: string, clientSecret: string) {
  if (!webhookAuthConfigured()) return false;
  return (
    clientId === env.RMBN_WEBHOOK_CLIENT_ID &&
    clientSecret === env.RMBN_WEBHOOK_CLIENT_SECRET
  );
}

function issuePair(clientId: string, scope = "read write"): RmbnTokenResponse {
  const accessToken = jwt.sign(
    { typ: "access", cid: clientId, scope } satisfies AccessClaims,
    signingSecret(),
    {
      expiresIn: ACCESS_TTL_SEC,
      issuer: ISSUER,
      audience: AUDIENCE,
    },
  );
  const refreshToken = jwt.sign(
    {
      typ: "refresh",
      cid: clientId,
      jti: randomBytes(16).toString("hex"),
    } satisfies RefreshClaims,
    signingSecret(),
    {
      expiresIn: REFRESH_TTL_SEC,
      issuer: ISSUER,
      audience: AUDIENCE,
    },
  );
  return {
    accessToken,
    tokenType: "Bearer",
    expiresIn: ACCESS_TTL_SEC,
    refreshToken,
    scope,
  };
}

/**
 * OAuth2 token endpoint for RMB → Kipit webhook auth (PDF §3 / §4 / §5).
 * Supports client_credentials and refresh_token bodies.
 */
export function issueRmbnWebhookToken(body: Record<string, unknown>): {
  ok: true;
  token: RmbnTokenResponse;
} | {
  ok: false;
  status: number;
  body: Record<string, string>;
} {
  if (!webhookAuthConfigured()) {
    return {
      ok: false,
      status: 503,
      body: {
        responsecode: "99",
        responsemessage: "RMBN webhook OAuth is not configured",
      },
    };
  }

  const clientId = String(body.clientId ?? body.client_id ?? "");
  const clientSecret = String(body.clientSecret ?? body.client_secret ?? "");
  const refreshToken = body.refreshToken ?? body.refresh_token;
  const grantType = String(body.grantType ?? body.grant_type ?? "").toLowerCase();

  if (refreshToken) {
    if (!credentialsMatch(clientId, clientSecret)) {
      return {
        ok: false,
        status: 401,
        body: { responsecode: "11", responsemessage: "Invalid client credentials" },
      };
    }
    try {
      const claims = jwt.verify(String(refreshToken), signingSecret(), {
        issuer: ISSUER,
        audience: AUDIENCE,
      }) as RefreshClaims;
      if (claims.typ !== "refresh" || claims.cid !== clientId) {
        return {
          ok: false,
          status: 401,
          body: { responsecode: "03", responsemessage: "Invalid refresh token" },
        };
      }
      return { ok: true, token: issuePair(clientId) };
    } catch {
      return {
        ok: false,
        status: 401,
        body: { responsecode: "03", responsemessage: "Invalid refresh token" },
      };
    }
  }

  if (grantType && grantType !== "client_credentials") {
    return {
      ok: false,
      status: 400,
      body: { responsecode: "05", responsemessage: "Invalid Request" },
    };
  }

  if (!credentialsMatch(clientId, clientSecret)) {
    return {
      ok: false,
      status: 401,
      body: { responsecode: "11", responsemessage: "Invalid client credentials" },
    };
  }

  const scope = String(body.scope ?? "read write");
  return { ok: true, token: issuePair(clientId, scope) };
}

/** Verify Bearer access token on inbound payment webhooks. */
export function verifyRmbnWebhookAccessToken(authorization: string | undefined): boolean {
  if (!webhookAuthConfigured() || !authorization?.startsWith("Bearer ")) return false;
  const token = authorization.slice("Bearer ".length).trim();
  if (!token) return false;
  try {
    const claims = jwt.verify(token, signingSecret(), {
      issuer: ISSUER,
      audience: AUDIENCE,
    }) as AccessClaims;
    return (
      claims.typ === "access" &&
      claims.cid === env.RMBN_WEBHOOK_CLIENT_ID
    );
  } catch {
    return false;
  }
}

export function rmbnWebhookFingerprint() {
  if (!webhookAuthConfigured()) return null;
  return createHash("sha256")
    .update(env.RMBN_WEBHOOK_CLIENT_ID)
    .digest("hex")
    .slice(0, 12);
}
