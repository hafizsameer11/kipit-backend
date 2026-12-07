import { Router } from "express";
import { z } from "zod";
import { asyncHandler, AppError } from "../lib/errors.js";
import { env, rmbnVaConfigured } from "../lib/env.js";
import { requireAdmin } from "../middleware/admin.js";
import {
  rmbnCheckPaymentStatus,
  rmbnCreateVirtualAccount,
  rmbnDefaultCallbackPath,
  rmbnDisableVirtualAccount,
  rmbnGetVirtualAccount,
  rmbnListTransactions,
  rmbnListVirtualAccounts,
  rmbnRequestAccessToken,
} from "../services/payments/rmbn/client.js";
import {
  issueRmbnWebhookToken,
  rmbnWebhookFingerprint,
  verifyRmbnWebhookAccessToken,
} from "../services/payments/rmbn/webhook-oauth.js";
import {
  listRmbnWebhookEvents,
  recordRmbnWebhookEvent,
} from "../services/payments/rmbn/webhook-store.js";
import type { RmbnPaymentNotification } from "../services/payments/rmbn/types.js";

/**
 * RMBN Virtual Account — isolated from Monnify/Paystack funding.
 * Mounted at /v1/rmbn. Activate in product flow only when ready.
 */
export const rmbnVaRouter = Router();

/** RMB calls this to get Bearer tokens before posting payment webhooks (PDF §3–5). */
rmbnVaRouter.post(
  "/oauth/token",
  asyncHandler(async (req, res) => {
    const result = issueRmbnWebhookToken(
      (req.body ?? {}) as Record<string, unknown>,
    );
    if (!result.ok) {
      return res.status(result.status).json(result.body);
    }
    res.json(result.token);
  }),
);

/**
 * Payment notification webhook.
 * Full URL = {onboarded base URL}{callbackPath}
 * e.g. https://api.a-kipbackend.online/v1/rmbn/webhook/payment
 */
rmbnVaRouter.post(
  "/webhook/payment",
  asyncHandler(async (req, res) => {
    if (!verifyRmbnWebhookAccessToken(req.headers.authorization)) {
      return res.status(401).json({
        error: "invalid_client",
        description: "Invalid client credentials",
      });
    }

    const payload = req.body as RmbnPaymentNotification;
    const paymentReference =
      payload.paymentreference ?? payload.paymentReference ?? "";

    try {
      const { duplicate, event } = await recordRmbnWebhookEvent(payload);
      if (duplicate) {
        return res.status(409).json({
          responsecode: "01",
          responsemessage: "DUPLICATE",
          paymentreference: event.paymentReference,
        });
      }

      console.log("[rmbn] webhook stored (not credited)", {
        paymentReference: event.paymentReference,
        virtualAccount: event.virtualAccount,
        amount: event.amount,
      });

      return res.json({
        responsecode: "00",
        responsemessage: "SUCCESS",
        paymentreference: event.paymentReference || paymentReference,
      });
    } catch (err) {
      console.error("[rmbn] webhook handler error", err);
      return res.status(500).json({
        responsecode: "99",
        responsemessage: "ERROR",
      });
    }
  }),
);

/** Status for ops — no secrets. */
rmbnVaRouter.get(
  "/status",
  requireAdmin,
  asyncHandler(async (_req, res) => {
    res.json({
      data: {
        outboundApiConfigured: rmbnVaConfigured(),
        webhookOauthConfigured: Boolean(
          env.RMBN_WEBHOOK_CLIENT_ID && env.RMBN_WEBHOOK_CLIENT_SECRET,
        ),
        webhookClientFingerprint: rmbnWebhookFingerprint(),
        apiBaseUrl: env.RMBN_API_BASE_URL || null,
        callbackPath: rmbnDefaultCallbackPath(),
        callbackBaseUrl: env.APP_BASE_URL,
        fullCallbackUrl: `${env.APP_BASE_URL.replace(/\/$/, "")}${rmbnDefaultCallbackPath()}`,
        settlementAccountConfigured: Boolean(env.RMBN_SETTLEMENT_ACCOUNT),
        note: "RMBN is not wired into wallet funding yet",
      },
    });
  }),
);

rmbnVaRouter.get(
  "/webhook/events",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const limit = Math.min(Number(req.query.limit ?? 50) || 50, 200);
    const events = await listRmbnWebhookEvents(limit);
    res.json({ data: events });
  }),
);

/**
 * Sandbox/admin probes against RMB UAT — requires outbound credentials from RMB.
 * Does not touch Kipit wallet balances.
 */
rmbnVaRouter.post(
  "/sandbox/token",
  requireAdmin,
  asyncHandler(async (_req, res) => {
    const token = await rmbnRequestAccessToken();
    res.json({
      data: {
        tokenType: token.tokenType,
        expiresIn: token.expiresIn,
        scope: token.scope,
        accessTokenPreview: `${token.accessToken.slice(0, 12)}…`,
      },
    });
  }),
);

rmbnVaRouter.post(
  "/sandbox/create-virtual-account",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        virtualAccountName: z.string().min(2).max(100),
        settlementAccount: z.string().length(10).optional(),
        settlementAccountName: z.string().min(2).max(100).optional(),
        callbackPath: z.string().startsWith("/").max(100).optional(),
      })
      .parse(req.body);

    const settlementAccount =
      body.settlementAccount ?? env.RMBN_SETTLEMENT_ACCOUNT;
    const settlementAccountName =
      body.settlementAccountName ??
      env.RMBN_SETTLEMENT_ACCOUNT_NAME ??
      "Kipit Asset Management Limited";

    if (!settlementAccount) {
      throw new AppError(
        400,
        "Set RMBN_SETTLEMENT_ACCOUNT or pass settlementAccount",
        "RMBN_SETTLEMENT_REQUIRED",
      );
    }

    const result = await rmbnCreateVirtualAccount({
      virtualAccountName: body.virtualAccountName,
      settlementAccount,
      settlementAccountName,
      callbackPath: body.callbackPath ?? rmbnDefaultCallbackPath(),
    });
    res.json({ data: result });
  }),
);

rmbnVaRouter.post(
  "/sandbox/get-virtual-account",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { virtualAccount } = z
      .object({ virtualAccount: z.string().min(8) })
      .parse(req.body);
    res.json({ data: await rmbnGetVirtualAccount(virtualAccount) });
  }),
);

rmbnVaRouter.post(
  "/sandbox/disable-virtual-account",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { virtualAccount } = z
      .object({ virtualAccount: z.string().min(8) })
      .parse(req.body);
    res.json({ data: await rmbnDisableVirtualAccount(virtualAccount) });
  }),
);

rmbnVaRouter.post(
  "/sandbox/list-virtual-accounts",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const page = z.number().int().positive().optional().parse(req.body?.page) ?? 1;
    res.json({ data: await rmbnListVirtualAccounts(page) });
  }),
);

rmbnVaRouter.post(
  "/sandbox/list-transactions",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        virtualAccount: z.string().min(8),
        page: z.number().int().positive().optional(),
      })
      .parse(req.body);
    res.json({
      data: await rmbnListTransactions(body.virtualAccount, body.page ?? 1),
    });
  }),
);

rmbnVaRouter.post(
  "/sandbox/check-payment-status",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        virtualAccount: z.string().min(8),
        amount: z.string().optional(),
        sessionId: z.string().optional(),
      })
      .parse(req.body);
    res.json({ data: await rmbnCheckPaymentStatus(body) });
  }),
);
