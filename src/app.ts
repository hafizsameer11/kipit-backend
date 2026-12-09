import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import path from "node:path";
import { errorHandler, AppError, asyncHandler } from "./lib/errors.js";
import { authRouter } from "./routes/auth.js";
import { walletRouter } from "./routes/wallet.js";
import { meRouter } from "./routes/me.js";
import { kycRouter } from "./routes/kyc.js";
import { investRouter } from "./routes/invest.js";
import { exploreRouter } from "./routes/explore.js";
import { withdrawRouter } from "./routes/withdraw.js";
import { portfolioRouter } from "./routes/portfolio.js";
import { settingsRouter } from "./routes/settings.js";
import { adminRouter } from "./routes/admin.js";
import { adminResourcesRouter } from "./routes/admin-resources.js";
import { adminConsoleRouter } from "./routes/admin-console.js";
import { appConfigRouter } from "./routes/app-config.js";
import { giftsRouter } from "./routes/gifts.js";
import { chatRouter } from "./routes/chat.js";
import { webhooksRouter } from "./routes/webhooks.js";
import { rmbnVaRouter } from "./routes/rmbn-va.js";
import { mediaRouter } from "./routes/media.js";
import { runMaturityEngine } from "./jobs/maturity.js";
import { runFlexBreakCredits } from "./jobs/flex-break.js";
import { runKycVerificationJob } from "./jobs/kyc-verify.js";
import { runMonnifyVaPollJob } from "./jobs/monnify-va-poll.js";
import { runAutoInvestJob } from "./jobs/auto-invest.js";
import { runGiftExpiryJob } from "./jobs/gift-expiry.js";
import { runApplyRateChangesJob } from "./jobs/apply-rate-changes.js";
import { runWalletReconJob } from "./jobs/wallet-recon.js";
import { runDueMarketingCampaignsJob } from "./jobs/marketing-campaigns.js";
import type { AuthRequest } from "./middleware/auth.js";
import { requireAuth } from "./middleware/auth.js";
import {
  env,
  monnifyUseMock,
  paystackUseMock,
  premblyUseMock,
  askAiLlmEnabled,
  rmbnVaConfigured,
} from "./lib/env.js";
import { requestContextMiddleware } from "./lib/request-context.js";

export function createApp() {
  const app = express();

  // Accurate client IP behind nginx / load balancer (used by auth rate limits).
  app.set("trust proxy", 1);

  // Allow admin/web apps on other origins to embed /uploads images (ticket attachments, KYC).
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
    }),
  );
  app.use(cors({ origin: true, credentials: true }));
  app.use(requestContextMiddleware);

  // Webhooks need raw body for signature verification — mount before JSON parser.
  app.use(
    "/v1/webhooks",
    express.raw({ type: "application/json" }),
    (req, _res, next) => {
      const buf = req.body as Buffer;
      const rawBody = Buffer.isBuffer(buf) ? buf.toString("utf8") : "";
      (req as typeof req & { rawBody?: string }).rawBody = rawBody;
      try {
        req.body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return next(new AppError(400, "Invalid JSON", "BAD_JSON"));
      }
      next();
    },
    webhooksRouter,
  );

  app.use(express.json({ limit: "12mb" }));
  app.use(morgan(process.env.NODE_ENV === "production" ? "combined" : "dev"));

  // Public static only for non-PII uploads (e.g. product docs).
  // KYC + support files require short-lived signed URLs via /v1/media/...
  app.use("/uploads", (req, res, next) => {
    const rel = req.path.replace(/^\/+/, "");
    if (rel.startsWith("kyc/") || rel.startsWith("support/")) {
      return res.status(404).json({
        error: {
          message: "Not found",
          code: "NOT_FOUND",
        },
      });
    }
    next();
  });
  app.use(
    "/uploads",
    express.static(path.resolve(process.cwd(), "uploads"), {
      fallthrough: true,
      maxAge: "7d",
      setHeaders(res) {
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cache-Control", "private, max-age=604800");
      },
    }),
  );

  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      service: "kipit-api",
      version: "0.3.0",
      time: new Date().toISOString(),
    });
  });

  app.get("/v1", (_req, res) => {
    res.json({
      name: "Kipit API",
      version: "v1",
      surfaces: ["consumer", "admin", "chat", "payments"],
      payments: {
        monnify: true,
        paystack: true,
        rmbnVirtualAccount: rmbnVaConfigured(),
        mode: env.PAYMENTS_MODE,
        monnifyMock: monnifyUseMock(),
        paystackMock: paystackUseMock(),
      },
      kyc: {
        provider: "prembly",
        mock: premblyUseMock(),
      },
      askAi: {
        llm: askAiLlmEnabled(),
        model: askAiLlmEnabled() ? env.OPENAI_MODEL : null,
      },
    });
  });

  app.use("/v1/media", mediaRouter);
  app.use("/v1/auth", authRouter);
  app.use("/v1/wallet", walletRouter);
  app.use("/v1/me", meRouter);
  app.use("/v1/kyc", kycRouter);
  app.use("/v1/invest", investRouter);
  app.use("/v1/explore", exploreRouter);
  app.use("/v1/withdraw", withdrawRouter);
  app.use("/v1/portfolio", portfolioRouter);
  app.use("/v1/settings", settingsRouter);
  app.use("/v1/app/config", appConfigRouter);
  app.use("/v1/chat", chatRouter);
  app.use("/v1/gifts", giftsRouter);
  /** RMBN VA — isolated; not used by wallet funding until switched on. */
  app.use("/v1/rmbn", rmbnVaRouter);
  app.use("/v1/admin", adminRouter);
  app.use("/v1/admin", adminResourcesRouter);
  app.use("/v1/admin", adminConsoleRouter);

  app.post(
    "/v1/admin/jobs/maturity/run",
    asyncHandler(async (_req, res) => {
      if (process.env.NODE_ENV === "production") {
        return res.status(404).json({ error: { message: "Not found" } });
      }
      const result = await runMaturityEngine();
      const flexBreaks = await runFlexBreakCredits();
      res.json({ data: { ...result, flexBreaks } });
    }),
  );

  app.post(
    "/v1/admin/jobs/kyc-verify/run",
    asyncHandler(async (_req, res) => {
      if (process.env.NODE_ENV === "production") {
        return res.status(404).json({ error: { message: "Not found" } });
      }
      const result = await runKycVerificationJob();
      res.json({ data: result });
    }),
  );

  app.post(
    "/v1/admin/jobs/monnify-va-poll/run",
    asyncHandler(async (_req, res) => {
      if (process.env.NODE_ENV === "production") {
        return res.status(404).json({ error: { message: "Not found" } });
      }
      const result = await runMonnifyVaPollJob();
      res.json({ data: result });
    }),
  );

  app.post(
    "/v1/admin/jobs/auto-invest/run",
    asyncHandler(async (_req, res) => {
      if (process.env.NODE_ENV === "production") {
        return res.status(404).json({ error: { message: "Not found" } });
      }
      const result = await runAutoInvestJob();
      res.json({ data: result });
    }),
  );

  app.post(
    "/v1/admin/jobs/gift-expiry/run",
    asyncHandler(async (_req, res) => {
      if (process.env.NODE_ENV === "production") {
        return res.status(404).json({ error: { message: "Not found" } });
      }
      const result = await runGiftExpiryJob();
      res.json({ data: result });
    }),
  );

  app.post(
    "/v1/admin/jobs/apply-rates/run",
    asyncHandler(async (_req, res) => {
      if (process.env.NODE_ENV === "production") {
        return res.status(404).json({ error: { message: "Not found" } });
      }
      const result = await runApplyRateChangesJob();
      res.json({ data: result });
    }),
  );

  app.post(
    "/v1/admin/jobs/wallet-recon/run",
    asyncHandler(async (_req, res) => {
      if (process.env.NODE_ENV === "production") {
        return res.status(404).json({ error: { message: "Not found" } });
      }
      const result = await runWalletReconJob();
      res.json({ data: result });
    }),
  );

  app.post(
    "/v1/admin/jobs/campaigns/run",
    asyncHandler(async (_req, res) => {
      if (process.env.NODE_ENV === "production") {
        return res.status(404).json({ error: { message: "Not found" } });
      }
      const result = await runDueMarketingCampaignsJob();
      res.json({ data: result });
    }),
  );

  app.get(
    "/v1/home/feed",
    requireAuth,
    asyncHandler(async (req: AuthRequest, res) => {
      const { prisma } = await import("./lib/prisma.js");
      const { recordFeedImpressions } = await import("./services/feed-impressions.js");
      const cards = await prisma.feedCard.findMany({
        where: { active: true },
        orderBy: { sortOrder: "asc" },
      });
      if (req.userId) {
        void recordFeedImpressions(
          req.userId,
          cards.map((card) => card.id),
        ).catch(() => undefined);
      }
      res.json({ data: cards });
    }),
  );

  app.use(errorHandler);
  return app;
}
