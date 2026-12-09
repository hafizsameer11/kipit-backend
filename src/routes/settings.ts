import { Router } from "express";
import { z } from "zod";
import { asyncHandler, AppError } from "../lib/errors.js";
import type { AuthRequest } from "../middleware/auth.js";
import { requireAuth } from "../middleware/auth.js";
import { prisma } from "../lib/prisma.js";
import {
  publicUser,
  requestOtp,
  revokeSession,
  setTransactionPin,
  verifyOtp,
  verifyTransactionPin,
} from "../services/auth.js";
import { writeAudit } from "../services/audit.js";
import { createUserNotification } from "../services/notify.js";
import {
  isOwnSupportUploadUrl,
  saveSupportAttachment,
} from "../services/uploads.js";
import { brandWrap, sendEmail } from "../services/email.js";

export const settingsRouter = Router();

/** B1 / B27 — Tier 1 profile completeness (personal + residential + next of kin). */
export function isProfileComplete(user: {
  dateOfBirth: Date | null;
  maritalStatus: string | null;
  spouseFullName: string | null;
  mothersMaidenName: string | null;
  maidenName: string | null;
  maidenNameNa: boolean;
  nationality: string | null;
  addressStreet: string | null;
  addressCity: string | null;
  addressState: string | null;
  addressLga: string | null;
  nextOfKinName: string | null;
  nextOfKinRelationship: string | null;
  nextOfKinPhone: string | null;
  nextOfKinAddress: string | null;
}) {
  if (!user.dateOfBirth) return false;
  if (!user.maritalStatus) return false;
  if (user.maritalStatus === "Married" && !user.spouseFullName?.trim()) return false;
  if (!user.mothersMaidenName?.trim()) return false;
  if (!user.maidenNameNa && !user.maidenName?.trim()) return false;
  if (!user.nationality?.trim()) return false;
  if (!user.addressStreet?.trim() || !user.addressCity?.trim()) return false;
  if (!user.addressState?.trim() || !user.addressLga?.trim()) return false;
  if (!user.nextOfKinName?.trim() || !user.nextOfKinRelationship?.trim()) return false;
  if (!user.nextOfKinPhone?.trim() || !user.nextOfKinAddress?.trim()) return false;
  return true;
}

const STATEMENT_KINDS = [
  "Account statement",
  "Transaction statement",
  "Portfolio statement",
] as const;

/** Max decoded attachment size (~4MB) so SMTP stays reliable. */
const MAX_STATEMENT_ATTACHMENT_BYTES = 4 * 1024 * 1024;

settingsRouter.get(
  "/profile",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.userId! } });
    const lockedFields: string[] = [];
    if (user.kycTier !== "TIER_0") {
      lockedFields.push("firstName", "surname");
    }
    if (user.gender) lockedFields.push("gender");
    if (user.dateOfBirth) lockedFields.push("dateOfBirth");
    if (user.phone) lockedFields.push("phone");

    const consents = await prisma.consentAcceptance.findMany({
      where: { userId: user.id },
      orderBy: { acceptedAt: "desc" },
    });

    const profileComplete = isProfileComplete(user);

    res.json({
      data: {
        ...publicUser(user),
        dateOfBirth: user.dateOfBirth,
        gender: user.gender,
        occupation: user.occupation,
        employmentStatus: user.employmentStatus,
        sourceOfFunds: user.sourceOfFunds,
        maritalStatus: user.maritalStatus,
        spouseFullName: user.spouseFullName,
        mothersMaidenName: user.mothersMaidenName,
        maidenName: user.maidenName,
        maidenNameNa: user.maidenNameNa,
        nationality: user.nationality,
        stateOfOrigin: user.stateOfOrigin,
        lgaOfOrigin: user.lgaOfOrigin,
        hometown: user.hometown,
        hometownLga: user.hometownLga,
        nextOfKin: {
          name: user.nextOfKinName,
          relationship: user.nextOfKinRelationship,
          phone: user.nextOfKinPhone,
          address: user.nextOfKinAddress,
        },
        address: {
          street: user.addressStreet,
          city: user.addressCity,
          state: user.addressState,
          lga: user.addressLga,
          pending: user.addressPending,
        },
        profileComplete,
        lockedFields,
        consents: consents.map((c) => ({
          docKey: c.docKey,
          version: c.version,
          acceptedAt: c.acceptedAt,
        })),
      },
    });
  }),
);

settingsRouter.patch(
  "/profile",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const body = z
      .object({
        phone: z.string().optional(),
        occupation: z.string().optional(),
        employmentStatus: z.string().optional(),
        sourceOfFunds: z.string().optional(),
        dateOfBirth: z.string().datetime().or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(),
        gender: z.string().optional(),
        biometricsLogin: z.boolean().optional(),
        biometricsTxn: z.boolean().optional(),
        firstName: z.string().min(1).optional(),
        middleName: z.string().optional().nullable(),
        surname: z.string().min(1).optional(),
        maritalStatus: z.enum(["Single", "Married", "Others"]).optional(),
        spouseFullName: z.string().optional().nullable(),
        mothersMaidenName: z.string().optional(),
        maidenName: z.string().optional().nullable(),
        maidenNameNa: z.boolean().optional(),
        nationality: z.string().optional(),
        stateOfOrigin: z.string().optional().nullable(),
        lgaOfOrigin: z.string().optional().nullable(),
        hometown: z.string().optional().nullable(),
        hometownLga: z.string().optional().nullable(),
        nextOfKinName: z.string().optional(),
        nextOfKinRelationship: z
          .enum(["Spouse", "Parent", "Brother", "Sister", "Child", "Other"])
          .optional(),
        nextOfKinPhone: z.string().optional(),
        nextOfKinAddress: z.string().optional(),
      })
      .parse(req.body);

    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.userId! } });
    if (user.kycTier !== "TIER_0") {
      if (body.firstName || body.surname) {
        throw new AppError(400, "Identity fields are locked after verification", "PROFILE_LOCKED");
      }
    }
    if (body.gender && user.gender) {
      throw new AppError(400, "Gender is already set. Contact support to change it.", "PROFILE_LOCKED");
    }
    if (body.dateOfBirth && user.dateOfBirth) {
      throw new AppError(400, "Date of birth is already set. Contact support to change it.", "PROFILE_LOCKED");
    }
    if (body.phone && user.phone) {
      throw new AppError(400, "Phone is already set. Contact support to change it.", "PROFILE_LOCKED");
    }

    const updated = await prisma.user.update({
      where: { id: req.userId! },
      data: {
        ...(body.phone !== undefined ? { phone: body.phone } : {}),
        ...(body.occupation !== undefined ? { occupation: body.occupation } : {}),
        ...(body.employmentStatus !== undefined ? { employmentStatus: body.employmentStatus } : {}),
        ...(body.sourceOfFunds !== undefined ? { sourceOfFunds: body.sourceOfFunds } : {}),
        ...(body.gender !== undefined ? { gender: body.gender } : {}),
        ...(body.biometricsLogin !== undefined ? { biometricsLogin: body.biometricsLogin } : {}),
        ...(body.biometricsTxn !== undefined ? { biometricsTxn: body.biometricsTxn } : {}),
        ...(body.firstName !== undefined ? { firstName: body.firstName } : {}),
        ...(body.middleName !== undefined ? { middleName: body.middleName } : {}),
        ...(body.surname !== undefined ? { surname: body.surname } : {}),
        ...(body.dateOfBirth !== undefined
          ? { dateOfBirth: new Date(body.dateOfBirth) }
          : {}),
        ...(body.maritalStatus !== undefined ? { maritalStatus: body.maritalStatus } : {}),
        ...(body.spouseFullName !== undefined ? { spouseFullName: body.spouseFullName } : {}),
        ...(body.mothersMaidenName !== undefined ? { mothersMaidenName: body.mothersMaidenName } : {}),
        ...(body.maidenName !== undefined ? { maidenName: body.maidenName } : {}),
        ...(body.maidenNameNa !== undefined ? { maidenNameNa: body.maidenNameNa } : {}),
        ...(body.nationality !== undefined ? { nationality: body.nationality } : {}),
        ...(body.stateOfOrigin !== undefined ? { stateOfOrigin: body.stateOfOrigin } : {}),
        ...(body.lgaOfOrigin !== undefined ? { lgaOfOrigin: body.lgaOfOrigin } : {}),
        ...(body.hometown !== undefined ? { hometown: body.hometown } : {}),
        ...(body.hometownLga !== undefined ? { hometownLga: body.hometownLga } : {}),
        ...(body.nextOfKinName !== undefined ? { nextOfKinName: body.nextOfKinName } : {}),
        ...(body.nextOfKinRelationship !== undefined
          ? { nextOfKinRelationship: body.nextOfKinRelationship }
          : {}),
        ...(body.nextOfKinPhone !== undefined ? { nextOfKinPhone: body.nextOfKinPhone } : {}),
        ...(body.nextOfKinAddress !== undefined ? { nextOfKinAddress: body.nextOfKinAddress } : {}),
      },
    });

    // B24 — email on profile update
    if (updated.email) {
      const { sendProfileUpdatedEmail, createUserNotification } = await import("../services/notify.js");
      const PROFILE_CHANGE_LABELS: Record<string, string> = {
        firstName: "First name",
        middleName: "Middle name",
        surname: "Surname",
        phone: "Phone number",
        dateOfBirth: "Date of birth",
        gender: "Gender",
        occupation: "Occupation",
        employmentStatus: "Employment status",
        sourceOfFunds: "Source of funds",
        maritalStatus: "Marital status",
        spouseFullName: "Spouse full name",
        mothersMaidenName: "Mother's maiden name",
        maidenName: "Maiden name",
        maidenNameNa: "Maiden name",
        nationality: "Nationality",
        stateOfOrigin: "State of origin",
        lgaOfOrigin: "LGA of origin",
        hometown: "Hometown",
        hometownLga: "Hometown LGA",
        nextOfKinName: "Next of kin name",
        nextOfKinRelationship: "Next of kin relationship",
        nextOfKinPhone: "Next of kin phone",
        nextOfKinAddress: "Next of kin address",
      };
      const changed = Object.keys(body).filter((k) => (body as Record<string, unknown>)[k] !== undefined);
      const changeSummary = changed.length
        ? changed.map((k) => PROFILE_CHANGE_LABELS[k] ?? k).join(", ")
        : "Profile details";
      await sendProfileUpdatedEmail({
        to: updated.email,
        firstName: updated.firstName,
        changeSummary,
      }).catch(() => undefined);
      await createUserNotification({
        userId: updated.id,
        title: "Profile updated",
        body: `Your profile was updated (${changeSummary}).`,
        href: "/settings/profile",
        pushKind: "security",
      }).catch(() => undefined);
    }

    res.json({
      data: {
        ...publicUser(updated),
        profileComplete: isProfileComplete(updated),
      },
    });
  }),
);

settingsRouter.patch(
  "/address",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const body = z
      .object({
        street: z.string().min(1),
        city: z.string().min(1),
        state: z.string().min(1),
        lga: z.string().min(1),
      })
      .parse(req.body);
    const user = await prisma.user.update({
      where: { id: req.userId! },
      data: {
        addressStreet: body.street,
        addressCity: body.city,
        addressState: body.state,
        addressLga: body.lga,
        addressPending: true,
      },
    });
    if (user.email) {
      const { sendProfileUpdatedEmail, createUserNotification } = await import("../services/notify.js");
      await sendProfileUpdatedEmail({
        to: user.email,
        firstName: user.firstName,
        changeSummary: "residential address",
      }).catch(() => undefined);
      await createUserNotification({
        userId: user.id,
        title: "Profile updated",
        body: "Your residential address was updated and is pending review.",
        href: "/settings/profile",
        pushKind: "security",
      }).catch(() => undefined);
    }
    res.json({
      data: {
        street: user.addressStreet,
        city: user.addressCity,
        state: user.addressState,
        lga: user.addressLga,
        pending: true,
      },
    });
  }),
);

settingsRouter.post(
  "/pin/verify",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const body = z.object({ pin: z.string().length(4) }).parse(req.body);
    await verifyTransactionPin(req.userId!, body.pin);
    res.json({ data: { ok: true } });
  }),
);

settingsRouter.post(
  "/pin/change",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const body = z
      .object({
        currentPin: z.string().length(4),
        newPin: z.string().length(4),
        confirmPin: z.string().length(4),
      })
      .parse(req.body);
    if (body.newPin !== body.confirmPin) {
      throw new AppError(400, "PINs do not match", "PIN_MISMATCH");
    }
    await verifyTransactionPin(req.userId!, body.currentPin);
    await setTransactionPin(req.userId!, body.newPin);
    await createUserNotification({
      userId: req.userId!,
      title: "Transaction PIN changed",
      body: "Your Kipit transaction PIN was updated. If this wasn’t you, reset your PIN and contact support.",
      href: "/settings/security",
      pushKind: "security",
    }).catch(() => undefined);
    res.json({ data: { ok: true } });
  }),
);

function parseDobInput(raw: string): Date | null {
  const trimmed = raw.trim();
  const iso = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
    ? trimmed
    : (() => {
        const m = trimmed.match(/^(\d{1,2})\s*[\/\-]\s*(\d{1,2})\s*[\/\-]\s*(\d{4})$/);
        if (!m) return null;
        const day = m[1]!.padStart(2, "0");
        const month = m[2]!.padStart(2, "0");
        return `${m[3]}-${month}-${day}`;
      })();
  if (!iso) return null;
  const d = new Date(`${iso}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

settingsRouter.post(
  "/pin/reset/request",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const body = z.object({ dateOfBirth: z.string().min(4) }).parse(req.body);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.userId! } });
    if (!user.email) {
      throw new AppError(400, "Add an email to your account before resetting your PIN", "EMAIL_REQUIRED");
    }
    const inputDob = parseDobInput(body.dateOfBirth);
    if (!inputDob || !user.dateOfBirth) {
      throw new AppError(400, "Date of birth does not match our records", "DOB_MISMATCH");
    }
    const stored = user.dateOfBirth.toISOString().slice(0, 10);
    const given = inputDob.toISOString().slice(0, 10);
    if (stored !== given) {
      throw new AppError(400, "Date of birth does not match our records", "DOB_MISMATCH");
    }

    const otp = await requestOtp({
      target: user.email,
      purpose: "PIN_RESET",
      userId: user.id,
    });

    const at = user.email.indexOf("@");
    const hint =
      at > 1
        ? `${user.email[0]}${"•".repeat(Math.min(at - 1, 4))}${user.email.slice(at)}`
        : user.email;

    res.json({
      data: {
        sent: true,
        targetHint: hint,
        expiresAt: otp.expiresAt,
        ...(otp.debugCode ? { debugCode: otp.debugCode } : {}),
      },
    });
  }),
);

settingsRouter.post(
  "/pin/reset",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const body = z
      .object({
        code: z.string().min(4).max(8),
        newPin: z.string().length(4),
        confirmPin: z.string().length(4),
      })
      .parse(req.body);
    if (body.newPin !== body.confirmPin) {
      throw new AppError(400, "PINs do not match", "PIN_MISMATCH");
    }
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.userId! } });
    if (!user.email) {
      throw new AppError(400, "Add an email to your account before resetting your PIN", "EMAIL_REQUIRED");
    }
    await verifyOtp({
      target: user.email,
      purpose: "PIN_RESET",
      code: body.code,
    });
    await setTransactionPin(user.id, body.newPin);
    await writeAudit({
      actorUserId: user.id,
      action: "user.pin_reset",
      entityType: "User",
      entityId: user.id,
    });
    await createUserNotification({
      userId: user.id,
      title: "Transaction PIN reset",
      body: "Your Kipit transaction PIN was reset successfully. If this wasn’t you, contact support immediately.",
      href: "/settings/security",
      pushKind: "security",
    }).catch(() => undefined);
    res.json({ data: { ok: true } });
  }),
);

settingsRouter.get(
  "/notifications",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const items = await prisma.notification.findMany({
      where: { userId: req.userId! },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    res.json({
      data: items.map((n) => ({
        id: n.id,
        title: n.title,
        body: n.body,
        href: n.href,
        read: Boolean(n.readAt),
        createdAt: n.createdAt,
      })),
    });
  }),
);

settingsRouter.post(
  "/notifications/:id/read",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    await prisma.notification.updateMany({
      where: { id: String(req.params.id), userId: req.userId! },
      data: { readAt: new Date() },
    });
    res.json({ data: { ok: true } });
  }),
);

settingsRouter.get(
  "/notification-prefs",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const prefs =
      (await prisma.notificationPref.findUnique({ where: { userId: req.userId! } })) ??
      (await prisma.notificationPref.create({ data: { userId: req.userId! } }));
    res.json({ data: prefs });
  }),
);

settingsRouter.patch(
  "/notification-prefs",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const body = z
      .object({
        emailDeposits: z.boolean().optional(),
        emailWithdrawals: z.boolean().optional(),
        emailInvestments: z.boolean().optional(),
        emailMaturities: z.boolean().optional(),
        emailDigest: z.boolean().optional(),
        emailMarketing: z.boolean().optional(),
        pushDeposits: z.boolean().optional(),
        pushWithdrawals: z.boolean().optional(),
        pushInvestments: z.boolean().optional(),
        pushMaturities: z.boolean().optional(),
        pushProducts: z.boolean().optional(),
        pushSecurity: z.boolean().optional(),
        pushKyc: z.boolean().optional(),
      })
      .parse(req.body);
    const prefs = await prisma.notificationPref.upsert({
      where: { userId: req.userId! },
      create: { userId: req.userId!, ...body },
      update: body,
    });
    res.json({ data: prefs });
  }),
);

settingsRouter.post(
  "/push-token",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const body = z
      .object({
        token: z.string().min(20).max(512),
        platform: z.string().max(32).optional(),
        deviceName: z.string().max(120).optional(),
      })
      .parse(req.body);
    const { upsertPushDevice } = await import("../services/push.js");
    const device = await upsertPushDevice({
      userId: req.userId!,
      token: body.token,
      platform: body.platform,
      deviceName: body.deviceName,
    });
    res.json({ data: { id: device.id, ok: true } });
  }),
);

settingsRouter.delete(
  "/push-token",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const token =
      typeof req.query.token === "string"
        ? req.query.token
        : typeof (req.body as { token?: string } | undefined)?.token === "string"
          ? (req.body as { token: string }).token
          : undefined;
    const { removePushDevice } = await import("../services/push.js");
    await removePushDevice({ userId: req.userId!, token });
    res.json({ data: { ok: true } });
  }),
);

settingsRouter.post(
  "/push-token/unregister",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const body = z
      .object({
        token: z.string().min(20).max(512).optional(),
      })
      .parse(req.body ?? {});
    const { removePushDevice } = await import("../services/push.js");
    await removePushDevice({ userId: req.userId!, token: body.token });
    res.json({ data: { ok: true } });
  }),
);

settingsRouter.get(
  "/referrals",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.userId! } });
    const referred = await prisma.user.findMany({
      where: { referredBy: user.referralCode },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        firstName: true,
        surname: true,
        createdAt: true,
        kycTier: true,
      },
    });

    const people = await Promise.all(
      referred.map(async (r) => {
        const funded =
          (await prisma.placement.count({ where: { userId: r.id }, take: 1 })) > 0 ||
          (await prisma.ledgerAccount.count({
            where: { userId: r.id, balanceKobo: { gt: 0 } },
            take: 1,
          })) > 0 ||
          (await prisma.journalLine.count({
            where: { account: { userId: r.id } },
            take: 1,
          })) > 0;
        return {
          id: r.id,
          name: `${r.firstName} ${r.surname}`.trim(),
          joined: r.createdAt.toISOString(),
          status: funded ? ("rewarded" as const) : ("pending" as const),
          note: funded ? "Funded account" : r.kycTier === "TIER_0" ? "Signed up" : "Verified",
          reward: funded ? 500 : 0,
        };
      }),
    );

    const rewardsEarned = people.reduce((sum, p) => sum + p.reward, 0);

    res.json({
      data: {
        code: user.referralCode,
        link: `https://www.mykipit.com/r/${user.referralCode}`,
        successfulReferrals: people.filter((p) => p.status === "rewarded").length,
        totalReferrals: people.length,
        rewardsEarned,
        people,
      },
    });
  }),
);

settingsRouter.post(
  "/help/attachments",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const body = z
      .object({
        contentType: z.string().min(3).max(100),
        dataBase64: z.string().min(32),
        filename: z.string().min(1).max(160).optional(),
      })
      .parse(req.body);
    const saved = await saveSupportAttachment({
      userId: req.userId!,
      contentType: body.contentType,
      dataBase64: body.dataBase64,
      originalName: body.filename,
    });
    res.status(201).json({
      data: {
        url: saved.url,
        path: saved.relativePath,
        bytes: saved.bytes,
        filename: saved.filename,
      },
    });
  }),
);

settingsRouter.post(
  "/help/tickets",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const body = z
      .object({
        category: z.string().min(1).max(80),
        subject: z.string().min(1).max(160),
        body: z.string().min(1).max(4000),
        attachmentUrl: z.string().min(8).max(500).optional(),
        attachmentName: z.string().min(1).max(160).optional(),
      })
      .parse(req.body);

    let attachmentUrl: string | undefined;
    let attachmentName: string | undefined;
    if (body.attachmentUrl) {
      if (!isOwnSupportUploadUrl(req.userId!, body.attachmentUrl)) {
        throw new AppError(400, "Invalid attachment. Upload the file again.", "UPLOAD_INVALID");
      }
      const { canonicalizeStoredUploadUrl } = await import("../lib/signed-media.js");
      attachmentUrl = canonicalizeStoredUploadUrl(body.attachmentUrl);
      attachmentName = body.attachmentName?.trim() || "attachment.jpg";
    }

    const ticket = await prisma.supportTicket.create({
      data: {
        userId: req.userId!,
        category: body.category,
        subject: body.subject,
        body: body.body,
        attachmentUrl: attachmentUrl ?? null,
        attachmentName: attachmentName ?? null,
        messages: {
          create: {
            author: "USER",
            body: body.body,
            attachmentUrl: attachmentUrl ?? null,
            attachmentName: attachmentName ?? null,
          },
        },
      },
    });
    await createUserNotification({
      userId: req.userId!,
      title: "Support ticket received",
      body: `We've logged “${ticket.subject}”. Our team typically replies within one business day.`,
      href: `/settings/help/tickets/${ticket.id}`,
      pushKind: "security",
    }).catch(() => undefined);
    const { signUploadUrl } = await import("../lib/signed-media.js");
    res.status(201).json({
      data: {
        id: ticket.id,
        status: ticket.status,
        category: ticket.category,
        subject: ticket.subject,
        attachmentUrl: signUploadUrl(ticket.attachmentUrl),
        attachmentName: ticket.attachmentName,
        createdAt: ticket.createdAt,
      },
    });
  }),
);

settingsRouter.get(
  "/help/tickets",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const rows = await prisma.supportTicket.findMany({
      where: { userId: req.userId! },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    const { signUploadUrl } = await import("../lib/signed-media.js");
    res.json({
      data: rows.map((t) => ({
        id: t.id,
        category: t.category,
        subject: t.subject,
        body: t.body,
        status: t.status,
        attachmentUrl: signUploadUrl(t.attachmentUrl),
        attachmentName: t.attachmentName,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
      })),
    });
  }),
);

settingsRouter.get(
  "/help/tickets/:id",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const ticket = await prisma.supportTicket.findFirst({
      where: { id: String(req.params.id), userId: req.userId! },
      include: { messages: { orderBy: { createdAt: "asc" } } },
    });
    if (!ticket) throw new AppError(404, "Ticket not found", "NOT_FOUND");

    const { signUploadUrl } = await import("../lib/signed-media.js");
    const messages =
      ticket.messages.length > 0
        ? ticket.messages
        : [
            {
              id: `legacy-${ticket.id}`,
              author: "USER",
              body: ticket.body,
              attachmentUrl: ticket.attachmentUrl,
              attachmentName: ticket.attachmentName,
              createdAt: ticket.createdAt,
            },
          ];

    res.json({
      data: {
        id: ticket.id,
        category: ticket.category,
        subject: ticket.subject,
        body: ticket.body,
        status: ticket.status,
        attachmentUrl: signUploadUrl(ticket.attachmentUrl),
        attachmentName: ticket.attachmentName,
        createdAt: ticket.createdAt,
        updatedAt: ticket.updatedAt,
        messages: messages.map((m) => ({
          id: m.id,
          author: m.author,
          body: m.body,
          attachmentUrl: signUploadUrl(
            "attachmentUrl" in m ? (m.attachmentUrl as string | null) : null,
          ),
          attachmentName: "attachmentName" in m ? m.attachmentName : null,
          createdAt: m.createdAt,
        })),
      },
    });
  }),
);

settingsRouter.post(
  "/help/tickets/:id/messages",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const body = z
      .object({
        body: z.string().min(1).max(4000),
        attachmentUrl: z.string().min(8).max(500).optional(),
        attachmentName: z.string().min(1).max(160).optional(),
      })
      .parse(req.body);
    const ticket = await prisma.supportTicket.findFirst({
      where: { id: String(req.params.id), userId: req.userId! },
    });
    if (!ticket) throw new AppError(404, "Ticket not found", "NOT_FOUND");
    if (ticket.status === "CLOSED" || ticket.status === "RESOLVED") {
      throw new AppError(
        400,
        "This ticket is closed. Submit a new one if you need more help.",
        "TICKET_CLOSED",
      );
    }

    let attachmentUrl: string | undefined;
    let attachmentName: string | undefined;
    if (body.attachmentUrl) {
      if (!isOwnSupportUploadUrl(req.userId!, body.attachmentUrl)) {
        throw new AppError(400, "Invalid attachment. Upload the file again.", "UPLOAD_INVALID");
      }
      const { canonicalizeStoredUploadUrl } = await import("../lib/signed-media.js");
      attachmentUrl = canonicalizeStoredUploadUrl(body.attachmentUrl);
      attachmentName = body.attachmentName?.trim() || "attachment.jpg";
    }

    // Ensure legacy tickets have an opening message before replies.
    const existingCount = await prisma.supportTicketMessage.count({
      where: { ticketId: ticket.id },
    });
    if (existingCount === 0) {
      await prisma.supportTicketMessage.create({
        data: {
          ticketId: ticket.id,
          author: "USER",
          body: ticket.body,
          attachmentUrl: ticket.attachmentUrl,
          attachmentName: ticket.attachmentName,
          createdAt: ticket.createdAt,
        },
      });
    }

    const message = await prisma.supportTicketMessage.create({
      data: {
        ticketId: ticket.id,
        author: "USER",
        body: body.body.trim(),
        attachmentUrl: attachmentUrl ?? null,
        attachmentName: attachmentName ?? null,
      },
    });
    await prisma.supportTicket.update({
      where: { id: ticket.id },
      data: {
        status: ticket.status === "OPEN" ? "OPEN" : "IN_PROGRESS",
        updatedAt: new Date(),
      },
    });

    const { signUploadUrl } = await import("../lib/signed-media.js");
    res.status(201).json({
      data: {
        id: message.id,
        author: message.author,
        body: message.body,
        attachmentUrl: signUploadUrl(message.attachmentUrl),
        attachmentName: message.attachmentName,
        createdAt: message.createdAt,
      },
    });
  }),
);

/**
 * Render a real Chromium/print PDF for Appendix C statements (B21/B22).
 * Client sends the already-assembled statement payload; server prints HTML → PDF.
 */
settingsRouter.post(
  "/statements/pdf",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const moneyRow = z.object({ label: z.string(), value: z.string() });
    const body = z
      .object({
        title: z.string().min(3).max(120),
        subtitle: z.string().max(240).optional(),
        reference: z.string().max(80).optional(),
        filename: z.string().min(3).max(120).optional(),
        rows: z.array(moneyRow).max(40).optional(),
        clientMeta: z.array(moneyRow).max(8).optional(),
        portfolioSummary: z.array(moneyRow).max(12).optional(),
        whtSection: z
          .array(
            z.object({
              label: z.string(),
              gross: z.string(),
              wht: z.string(),
              net: z.string(),
            }),
          )
          .max(20)
          .optional(),
        investments: z
          .array(
            z.object({
              plan: z.string(),
              principal: z.string(),
              rate: z.string(),
              maturity: z.string(),
              gross: z.string(),
              wht: z.string(),
              net: z.string(),
              valueAtMaturity: z.string(),
            }),
          )
          .max(80)
          .optional(),
        transactions: z
          .array(
            z.object({
              date: z.string(),
              description: z.string(),
              reference: z.string(),
              credit: z.string(),
              debit: z.string(),
            }),
          )
          .max(400)
          .optional(),
      })
      .parse(req.body);

    const { renderStatementPdf } = await import("../services/statement-pdf.js");
    let pdf: Buffer;
    try {
      pdf = await renderStatementPdf(body);
    } catch (err) {
      const message = err instanceof Error ? err.message : "PDF render failed";
      throw new AppError(500, `Could not generate statement PDF (${message})`, "PDF_RENDER_FAILED");
    }
    if (!pdf.length || pdf.length > MAX_STATEMENT_ATTACHMENT_BYTES) {
      throw new AppError(500, "Generated PDF was empty or too large", "PDF_INVALID");
    }

    const safeTitle = body.title.replace(/[^\w\s-]/g, "").trim() || "Statement";
    const filename =
      body.filename?.replace(/[^\w.\- ]+/g, "_") ||
      `kipit-${safeTitle.toLowerCase().replace(/\s+/g, "-")}.pdf`;

    await writeAudit({
      actorUserId: req.userId!,
      action: "user.statement_pdf",
      entityType: "User",
      entityId: req.userId!,
      after: { title: body.title, reference: body.reference, bytes: pdf.length },
    }).catch(() => undefined);

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Content-Length", String(pdf.length));
    res.send(pdf);
  }),
);

/**
 * Email a statement with an attached file the client already generated.
 * Additive endpoint — app/web mailto flows stay unchanged until they opt in.
 */
settingsRouter.post(
  "/statements/email",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const body = z
      .object({
        kind: z.enum(STATEMENT_KINDS),
        from: z.string().min(8).max(32),
        to: z.string().min(8).max(32),
        filename: z.string().min(3).max(120).optional(),
        /** Base64 (optional data: URL prefix). HTML or PDF from the client. */
        contentBase64: z.string().min(20).max(8_000_000),
        contentType: z
          .enum(["text/html", "application/pdf", "application/octet-stream"])
          .optional()
          .default("text/html"),
        summary: z.string().max(2000).optional(),
      })
      .parse(req.body);

    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.userId! } });
    if (!user.email) {
      throw new AppError(400, "Add an email to your account before emailing statements", "EMAIL_REQUIRED");
    }

    const raw = body.contentBase64.includes(",")
      ? body.contentBase64.slice(body.contentBase64.indexOf(",") + 1)
      : body.contentBase64;
    let content: Buffer;
    try {
      content = Buffer.from(raw, "base64");
    } catch {
      throw new AppError(400, "Invalid statement attachment encoding", "INVALID_ATTACHMENT");
    }
    if (!content.length || content.length > MAX_STATEMENT_ATTACHMENT_BYTES) {
      throw new AppError(
        400,
        "Statement attachment must be under 4 MB",
        "ATTACHMENT_TOO_LARGE",
      );
    }

    const safeKind = body.kind.replace(/[^\w\s-]/g, "").trim() || "Statement";
    const filename =
      body.filename?.replace(/[^\w.\- ]+/g, "_") ||
      `kipit-${safeKind.toLowerCase().replace(/\s+/g, "-")}.html`;
    const period = `${body.from} to ${body.to}`;
    const summary =
      body.summary?.trim() ||
      `Your Kipit ${body.kind.toLowerCase()} for ${period} is attached.`;

    const subject = `Kipit ${body.kind} · ${period}`;
    const text = [
      `Hi ${user.firstName || "there"},`,
      "",
      summary,
      "",
      "The statement file is attached to this email.",
      "",
      "— Kipit Asset Management Limited",
    ].join("\n");
    const html = brandWrap(
      body.kind,
      `<p style="margin:0 0 12px">Hi ${user.firstName || "there"},</p>
       <p style="margin:0 0 12px">${summary}</p>
       <p style="margin:0;color:#64748b;font-size:13px">Period: <strong>${period}</strong>. The file is attached.</p>`,
    );

    const sent = await sendEmail({
      to: user.email,
      subject,
      text,
      html,
      attachments: [
        {
          filename,
          content,
          contentType: body.contentType,
        },
      ],
    });

    await writeAudit({
      actorUserId: user.id,
      action: "user.statement_email",
      entityType: "User",
      entityId: user.id,
      after: { kind: body.kind, from: body.from, to: body.to, provider: sent.provider },
    }).catch(() => undefined);

    const { createUserNotification } = await import("../services/notify.js");
    await createUserNotification({
      userId: user.id,
      title: "Statement emailed",
      body: `${body.kind} for ${period} was sent to ${user.email}.`,
      href: "/settings",
      pushKind: "general",
      skipPush: true,
    }).catch(() => undefined);

    res.json({ data: { ok: true, messageId: sent.id, provider: sent.provider } });
  }),
);

settingsRouter.get(
  "/learn",
  asyncHandler(async (_req, res) => {
    const articles = await prisma.learnArticle.findMany({
      where: { published: true },
      orderBy: { createdAt: "desc" },
    });
    res.json({
      data: articles.map((a) => ({
        id: a.id,
        slug: a.slug,
        title: a.title,
        summary: a.summary,
        category: a.category,
      })),
    });
  }),
);

settingsRouter.get(
  "/learn/:slug",
  asyncHandler(async (req, res) => {
    const a = await prisma.learnArticle.findUnique({ where: { slug: String(req.params.slug) } });
    if (!a) throw new AppError(404, "Article not found", "NOT_FOUND");
    res.json({ data: a });
  }),
);

settingsRouter.get(
  "/feed",
  asyncHandler(async (_req, res) => {
    const cards = await prisma.feedCard.findMany({
      where: { active: true },
      orderBy: { sortOrder: "asc" },
    });
    res.json({ data: cards });
  }),
);

settingsRouter.delete(
  "/sessions/:sessionId",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    await revokeSession(String(req.params.sessionId), req.userId!);
    res.status(204).send();
  }),
);

settingsRouter.get(
  "/account-deletion",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const {
      ACCOUNT_DELETION_REASON_CODES,
      ACCOUNT_DELETION_REASON_LABELS,
      ACCOUNT_DELETION_HOLD_DAYS,
    } = await import("../lib/account-deletion.js");
    const { findOpenDeletionRequest, serializeDeletionRequest } = await import(
      "../services/account-deletion.js"
    );
    const open = await findOpenDeletionRequest(req.userId!);
    const latest =
      open ??
      (await prisma.accountDeletionRequest.findFirst({
        where: { userId: req.userId! },
        orderBy: { createdAt: "desc" },
      }));
    res.json({
      data: {
        holdDays: ACCOUNT_DELETION_HOLD_DAYS,
        reasons: ACCOUNT_DELETION_REASON_CODES.map((code) => ({
          code,
          label: ACCOUNT_DELETION_REASON_LABELS[code],
        })),
        request: latest ? serializeDeletionRequest(latest) : null,
      },
    });
  }),
);

settingsRouter.post(
  "/account-deletion",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const { ACCOUNT_DELETION_REASON_CODES, isAccountDeletionReasonCode } = await import(
      "../lib/account-deletion.js"
    );
    const { findOpenDeletionRequest, scheduledPurgeAtFrom, serializeDeletionRequest } =
      await import("../services/account-deletion.js");

    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.userId! } });
    if (user.frozen && user.frozenReason === "Account deletion completed") {
      throw new AppError(403, "This account has already been deleted.", "ACCOUNT_DELETED");
    }

    const open = await findOpenDeletionRequest(req.userId!);
    if (open) {
      throw new AppError(
        409,
        "You already have an account deletion request in progress. You can check its status instead.",
        "DELETION_ALREADY_OPEN",
      );
    }

    const body = z
      .object({
        reasonCode: z.enum(
          ACCOUNT_DELETION_REASON_CODES as unknown as [
            (typeof ACCOUNT_DELETION_REASON_CODES)[number],
            ...(typeof ACCOUNT_DELETION_REASON_CODES)[number][],
          ],
        ),
        reasonDetail: z.string().trim().max(2000).optional(),
      })
      .parse(req.body);

    if (!isAccountDeletionReasonCode(body.reasonCode)) {
      throw new AppError(400, "Invalid reason", "INVALID_REASON");
    }
    if (body.reasonCode === "OTHER" && (!body.reasonDetail || body.reasonDetail.length < 8)) {
      throw new AppError(
        400,
        "Please describe your reason (at least 8 characters).",
        "REASON_DETAIL_REQUIRED",
      );
    }

    const row = await prisma.accountDeletionRequest.create({
      data: {
        userId: req.userId!,
        reasonCode: body.reasonCode,
        reasonDetail:
          body.reasonCode === "OTHER"
            ? body.reasonDetail!.trim()
            : body.reasonDetail?.trim() || null,
        status: "SUBMITTED",
        scheduledPurgeAt: scheduledPurgeAtFrom(),
      },
    });

    await writeAudit({
      actorUserId: req.userId!,
      action: "account_deletion.submitted",
      entityType: "AccountDeletionRequest",
      entityId: row.id,
      after: { reasonCode: row.reasonCode },
    });

    await createUserNotification({
      userId: req.userId!,
      title: "Deletion request received",
      body: `We'll review your account and complete checks. Removal is scheduled on or after ${row.scheduledPurgeAt.toISOString().slice(0, 10)}.`,
      href: "/settings/delete-account",
      pushKind: "security",
    }).catch(() => undefined);

    res.status(201).json({ data: serializeDeletionRequest(row) });
  }),
);

/** B25 — published legal documents + whether the user must re-accept. */
settingsRouter.get(
  "/legal",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const { ensureLegalDocuments } = await import("../services/legal-documents.js");
    await ensureLegalDocuments();
    const docs = await prisma.legalDocument.findMany({
      where: { published: true },
      orderBy: [{ docKey: "asc" }, { publishedAt: "desc" }],
    });
    // Latest published version per docKey
    const latest = new Map<string, (typeof docs)[number]>();
    for (const d of docs) {
      if (!latest.has(d.docKey)) latest.set(d.docKey, d);
    }
    const acceptances = await prisma.consentAcceptance.findMany({
      where: { userId: req.userId! },
    });
    const accepted = new Map(acceptances.map((a) => [`${a.docKey}:${a.version}`, a]));
    res.json({
      data: [...latest.values()].map((d) => ({
        id: d.id,
        docKey: d.docKey,
        title: d.title,
        version: d.version,
        fileUrl: d.fileUrl,
        publishedAt: d.publishedAt,
        accepted: accepted.has(`${d.docKey}:${d.version}`),
      })),
    });
  }),
);

settingsRouter.post(
  "/legal/accept",
  requireAuth,
  asyncHandler(async (req: AuthRequest, res) => {
    const body = z
      .object({
        docKey: z.string().min(1),
        version: z.string().min(1),
      })
      .parse(req.body);
    const doc = await prisma.legalDocument.findFirst({
      where: { docKey: body.docKey, version: body.version, published: true },
    });
    if (!doc) throw new AppError(404, "Document not found", "NOT_FOUND");
    await prisma.consentAcceptance.create({
      data: {
        userId: req.userId!,
        docKey: body.docKey,
        version: body.version,
      },
    });
    res.status(201).json({ data: { ok: true, docKey: body.docKey, version: body.version } });
  }),
);
