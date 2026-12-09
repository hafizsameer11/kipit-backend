import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../lib/errors.js";
import type { AuthRequest } from "../middleware/auth.js";
import { requireAuth } from "../middleware/auth.js";
import {
  bodyEmailKey,
  bodyTargetKey,
  rateLimit,
} from "../middleware/rate-limit.js";
import {
  createSession,
  loginWithGoogleIdToken,
  loginWithPassword,
  publicUser,
  refreshSession,
  registerUser,
  requestOtp,
  resetPasswordWithOtp,
  revokeSession,
  setAccountPassword,
  setTransactionPin,
  verifyOtp,
} from "../services/auth.js";
import { prisma } from "../lib/prisma.js";
import { getWalletBalanceKobo } from "../services/ledger.js";
import { koboToNaira } from "../lib/crypto.js";

export const authRouter = Router();

const limitLogin = rateLimit({
  prefix: "auth:login",
  limit: 20,
  windowSec: 15 * 60,
  accountKey: bodyEmailKey,
});
const limitOtpRequest = rateLimit({
  prefix: "auth:otp-request",
  limit: 8,
  windowSec: 15 * 60,
  accountKey: bodyTargetKey,
});
const limitOtpVerify = rateLimit({
  prefix: "auth:otp-verify",
  limit: 30,
  windowSec: 15 * 60,
  accountKey: bodyTargetKey,
});
const limitPasswordReset = rateLimit({
  prefix: "auth:password-reset",
  limit: 8,
  windowSec: 15 * 60,
  accountKey: bodyTargetKey,
});
const limitRegister = rateLimit({
  prefix: "auth:register",
  limit: 10,
  windowSec: 60 * 60,
  accountKey: bodyEmailKey,
});
const limitGoogle = rateLimit({
  prefix: "auth:google",
  limit: 20,
  windowSec: 15 * 60,
});

authRouter.post(
  "/funnel",
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        step: z.string().min(1).max(40),
        email: z.string().email().optional(),
        phone: z.string().optional(),
        deviceId: z.string().optional(),
        completed: z.boolean().optional(),
        metadata: z.record(z.unknown()).optional(),
      })
      .parse(req.body);
    const { logSignupStep } = await import("../services/signup-funnel.js");
    const row = await logSignupStep(body);
    res.status(201).json({ data: { id: row?.id ?? null, ok: true } });
  }),
);

authRouter.post(
  "/register",
  limitRegister,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        email: z.string().email(),
        password: z.string().min(8),
        firstName: z.string().min(1),
        middleName: z.string().optional(),
        surname: z.string().min(1),
        referralCode: z.string().optional(),
        biometricsLogin: z.boolean().optional(),
        biometricsTxn: z.boolean().optional(),
        dateOfBirth: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional(),
        phone: z.string().min(7).max(20).optional(),
      })
      .parse(req.body);

    const user = await registerUser({
      ...body,
      ipAddress: req.ip,
      userAgent: req.get("user-agent") ?? undefined,
    });

    const otp = await requestOtp({
      target: body.email,
      purpose: "SIGNUP",
      userId: user.id,
    });

    res.status(201).json({
      data: {
        user: publicUser(user),
        otp,
      },
    });
  }),
);

authRouter.post(
  "/otp/request",
  limitOtpRequest,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        target: z.string().min(3),
        purpose: z.enum(["SIGNUP", "LOGIN", "PASSWORD_RESET", "PIN_RESET"]),
      })
      .parse(req.body);

    const otp = await requestOtp({
      target: body.target,
      purpose: body.purpose,
    });

    res.json({ data: otp });
  }),
);

authRouter.post(
  "/otp/verify",
  limitOtpVerify,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        target: z.string().min(3),
        purpose: z.enum(["SIGNUP", "LOGIN", "PASSWORD_RESET", "PIN_RESET"]),
        code: z.string().min(4).max(8),
        /** When true, validate without consuming so a later reset can still use the code. */
        peek: z.boolean().optional(),
      })
      .parse(req.body);

    if (body.peek) {
      const { checkOtp } = await import("../services/auth.js");
      await checkOtp({ target: body.target, purpose: body.purpose, code: body.code });
    } else {
      await verifyOtp(body);
    }
    res.json({ data: { verified: true } });
  }),
);

authRouter.get(
  "/email-available",
  asyncHandler(async (req, res) => {
    const email = String(req.query.email || "")
      .trim()
      .toLowerCase();
    if (!email || !email.includes("@")) {
      res.status(400).json({ error: { message: "Valid email required", code: "EMAIL_INVALID" } });
      return;
    }
    const existing = await prisma.user.findUnique({ where: { email } });
    res.json({ data: { available: !existing } });
  }),
);

authRouter.get(
  "/referral/:code",
  asyncHandler(async (req, res) => {
    const code = String(req.params.code || "")
      .trim()
      .toUpperCase();
    if (code.length < 4) {
      res.json({ data: { valid: false } });
      return;
    }
    const user = await prisma.user.findFirst({
      where: { referralCode: { equals: code, mode: "insensitive" } },
      select: { firstName: true, referralCode: true },
    });
    res.json({
      data: user
        ? { valid: true, code: user.referralCode, inviterFirstName: user.firstName }
        : { valid: false },
    });
  }),
);

authRouter.post(
  "/google",
  limitGoogle,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        idToken: z.string().min(20),
        deviceName: z.string().optional(),
      })
      .parse(req.body);

    const session = await loginWithGoogleIdToken({
      idToken: body.idToken,
      deviceName: body.deviceName,
      ipAddress: req.ip,
      userAgent: req.get("user-agent") ?? undefined,
    });

    res.json({ data: session });
  }),
);

authRouter.post(
  "/login",
  limitLogin,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        email: z.string().email(),
        password: z.string().min(1),
        deviceName: z.string().optional(),
      })
      .parse(req.body);

    const session = await loginWithPassword({
      ...body,
      ipAddress: req.ip,
      userAgent: req.get("user-agent") ?? undefined,
    });

    res.json({ data: session });
  }),
);

authRouter.post(
  "/refresh",
  asyncHandler(async (req, res) => {
    const body = z.object({ refreshToken: z.string().min(10) }).parse(req.body);
    const session = await refreshSession(body.refreshToken);
    res.json({ data: session });
  }),
);

authRouter.post(
  "/password/reset",
  limitPasswordReset,
  asyncHandler(async (req, res) => {
    const body = z
      .object({
        target: z.string().min(3),
        code: z.string().min(4).max(8),
        password: z.string().min(8),
      })
      .parse(req.body);

    await resetPasswordWithOtp(body);
    res.json({ data: { ok: true } });
  }),
);

/** First-time password for Google / passwordless accounts (authenticated). */
authRouter.post(
  "/password/set",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const body = z
      .object({
        password: z.string().min(8),
        confirmPassword: z.string().min(8),
      })
      .parse(req.body);

    if (body.password !== body.confirmPassword) {
      return res.status(400).json({
        error: { message: "Passwords do not match", code: "PASSWORD_MISMATCH" },
      });
    }

    const user = await setAccountPassword(req.userId!, body.password);
    res.json({ data: { user } });
  }),
);

authRouter.post(
  "/pin",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const body = z
      .object({
        pin: z.string().length(4),
        confirmPin: z.string().length(4),
      })
      .parse(req.body);

    if (body.pin !== body.confirmPin) {
      return res.status(400).json({
        error: { message: "PINs do not match", code: "PIN_MISMATCH" },
      });
    }

    const user = await setTransactionPin(req.userId!, body.pin);
    res.json({ data: { user: publicUser(user) } });
  }),
);

authRouter.get(
  "/me",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.userId! } });
    const walletKobo = await getWalletBalanceKobo(user.id);
    res.json({
      data: {
        user: publicUser(user),
        wallet: {
          currency: "NGN",
          balanceKobo: walletKobo.toString(),
          balance: koboToNaira(walletKobo),
        },
      },
    });
  }),
);

authRouter.get(
  "/sessions",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const sessions = await prisma.session.findMany({
      where: { userId: req.userId!, revokedAt: null },
      orderBy: { lastActiveAt: "desc" },
      select: {
        id: true,
        deviceName: true,
        userAgent: true,
        ipAddress: true,
        lastActiveAt: true,
        createdAt: true,
      },
    });
    res.json({
      data: {
        currentSessionId: req.sessionId,
        sessions,
      },
    });
  }),
);

authRouter.delete(
  "/sessions/:sessionId",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    await revokeSession(String(req.params.sessionId), req.userId!);
    res.status(204).send();
  }),
);

authRouter.post(
  "/logout",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    await revokeSession(req.sessionId!, req.userId!);
    res.status(204).send();
  }),
);

/** Dev helper: issue session after register without full OTP UI. */
authRouter.post(
  "/dev/session",
  asyncHandler(async (req, res) => {
    if (process.env.NODE_ENV === "production") {
      return res.status(404).json({ error: { message: "Not found" } });
    }
    const body = z.object({ userId: z.string().min(1) }).parse(req.body);
    const session = await createSession({
      userId: body.userId,
      deviceName: "dev",
      userAgent: req.get("user-agent") ?? undefined,
      ipAddress: req.ip,
    });
    res.json({ data: session });
  }),
);
