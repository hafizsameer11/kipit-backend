import { env, rmbnVaConfigured, rmbnVaBaseUrl } from "../../../lib/env.js";
import { AppError } from "../../../lib/errors.js";
import type {
  RmbnCreateVirtualAccountInput,
  RmbnCreateVirtualAccountResult,
  RmbnTokenResponse,
} from "./types.js";

let cachedToken: { value: string; expiresAt: number } | null = null;

function assertConfigured() {
  if (!rmbnVaConfigured()) {
    throw new AppError(
      503,
      "RMBN Virtual Account API credentials are not configured",
      "RMBN_NOT_CONFIGURED",
    );
  }
}

/**
 * Outbound OAuth against RMB Virtual Account API (PDF §4).
 * Credentials come from RMB after onboarding email — keep separate from webhook OAuth.
 */
export async function rmbnRequestAccessToken(): Promise<RmbnTokenResponse> {
  assertConfigured();
  if (cachedToken && cachedToken.expiresAt > Date.now() + 30_000) {
    return {
      accessToken: cachedToken.value,
      tokenType: "Bearer",
      expiresIn: Math.max(0, Math.floor((cachedToken.expiresAt - Date.now()) / 1000)),
      refreshToken: "",
      scope: "read write",
    };
  }

  const res = await fetch(`${rmbnVaBaseUrl()}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientId: env.RMBN_API_CLIENT_ID,
      clientSecret: env.RMBN_API_CLIENT_SECRET,
      grantType: "client_credentials",
      scope: "read write",
    }),
  });
  const json = (await res.json()) as RmbnTokenResponse & {
    responsecode?: string;
    responsemessage?: string;
  };
  if (!res.ok || !json.accessToken) {
    throw new AppError(
      502,
      json.responsemessage ?? "RMBN auth failed",
      "RMBN_AUTH",
    );
  }
  cachedToken = {
    value: json.accessToken,
    expiresAt: Date.now() + (json.expiresIn ?? 3500) * 1000,
  };
  return json;
}

async function rmbnFetch<T>(path: string, body: unknown): Promise<T> {
  assertConfigured();
  const token = await rmbnRequestAccessToken();
  const res = await fetch(`${rmbnVaBaseUrl()}${path.startsWith("/") ? path : `/${path}`}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token.accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as T;
  return json;
}

/** Create a single virtual account. Not used by wallet funding yet. */
export async function rmbnCreateVirtualAccount(
  input: RmbnCreateVirtualAccountInput,
): Promise<RmbnCreateVirtualAccountResult> {
  return rmbnFetch<RmbnCreateVirtualAccountResult>("/createvirtualAccount", {
    virtualAccountName: input.virtualAccountName,
    settlementAccount: input.settlementAccount,
    settlementAccountName: input.settlementAccountName,
    callbackPath: input.callbackPath,
  });
}

export async function rmbnGetVirtualAccount(virtualAccount: string) {
  return rmbnFetch("/getvirtualAccount", { virtualAccount });
}

export async function rmbnDisableVirtualAccount(virtualAccount: string) {
  return rmbnFetch("/disableVirtualAccount", { virtualAccount });
}

export async function rmbnListVirtualAccounts(page = 1) {
  return rmbnFetch("/listVirtualAccounts", { page });
}

export async function rmbnListTransactions(virtualAccount: string, page = 1) {
  return rmbnFetch("/listTransactions", { VirtualAccount: virtualAccount, page });
}

export async function rmbnDayTransactionsList(input: {
  settlementAccount: string;
  tranDate: string;
  page?: number;
}) {
  return rmbnFetch("/dayTransactionslist", {
    settlementAccount: input.settlementAccount,
    tranDate: input.tranDate,
    Page: input.page ?? 1,
  });
}

export async function rmbnCheckPaymentStatus(input: {
  virtualAccount: string;
  amount?: string;
  sessionId?: string;
}) {
  return rmbnFetch("/checkpaymentstatus", {
    virtualaccount: input.virtualAccount,
    ...(input.amount ? { amount: input.amount } : {}),
    ...(input.sessionId ? { sessionid: input.sessionId } : {}),
  });
}

/** Default callback path registered with each VA (concatenated with onboarded base URL). */
export function rmbnDefaultCallbackPath() {
  return env.RMBN_WEBHOOK_CALLBACK_PATH || "/v1/rmbn/webhook/payment";
}
