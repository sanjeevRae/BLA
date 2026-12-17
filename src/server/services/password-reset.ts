import "server-only";

import { createHash, randomBytes } from "node:crypto";

import { compare, hash } from "bcryptjs";
import { z } from "zod";

import { prisma } from "@/lib/db/prisma";
import { DomainValidationError } from "@/lib/errors";
import { sendMail } from "@/lib/mailer";
import { notifyUsersInTx, userIdsWithRoles } from "@/server/services/notifications";
import { newPasswordSchema } from "@/server/services/users";

// Limit valid requests even for unknown or inactive accounts. Missing IP
// metadata shares a single bucket, so it cannot disable the limit.
export const PASSWORD_RESET_IP_LIMIT = 20;
export const PASSWORD_RESET_IP_WINDOW_MS = 10 * 60 * 1000;
export const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
export const PASSWORD_RESET_RATE_LIMIT = 3;
export const PASSWORD_RESET_RATE_WINDOW_MS = 60 * 60 * 1000;

/** The one response every requester sees, account or not. */
export const PASSWORD_RESET_GENERIC_MESSAGE =
  "If your account is eligible, check your email for a reset link. Contact your administrator if it doesn’t arrive.";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function hashPasswordResetToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

function identifierFor(email: string): string {
  return `password-reset:${email}`;
}

export interface PasswordResetRequestMeta {
  ipAddress: string | null;
  userAgent: string | null;
}

export const requestPasswordResetSchema = z.object({
  email: z.string().email().max(254),
});
export type RequestPasswordResetInput = z.infer<typeof requestPasswordResetSchema>;

/**
 * Reserve the IP and email budgets, replace any previous token, and record
 * the request in one transaction. All workers lock IP first, then email.
 * SMTP runs outside the transaction so it never holds a pooled connection.
 */
async function issueResetToken(email: string, meta: PasswordResetRequestMeta) {
  const { ipAddress, userAgent } = meta;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1, hashtext(${ipAddress ?? "unknown"}))`;
    const ipCount = await tx.auditLog.count({
      where: {
        action: { in: ["auth.password_reset_requested", "auth.password_reset_throttled"] },
        ipAddress,
        createdAt: { gte: new Date(Date.now() - PASSWORD_RESET_IP_WINDOW_MS) },
      },
    });
    // Stop writing rows once the IP budget is exhausted.
    if (ipCount >= PASSWORD_RESET_IP_LIMIT) return null;

    await tx.$executeRaw`SELECT pg_advisory_xact_lock(2, hashtext(${email}))`;
    const recentRequests = await tx.auditLog.count({
      where: {
        action: "auth.password_reset_requested",
        createdAt: { gte: new Date(Date.now() - PASSWORD_RESET_RATE_WINDOW_MS) },
        after: { path: ["email"], equals: email },
      },
    });
    if (recentRequests >= PASSWORD_RESET_RATE_LIMIT) {
      // Charge the IP without extending the account's lockout.
      await tx.auditLog.create({
        data: {
          action: "auth.password_reset_throttled",
          entityType: "User",
          after: { email, outcome: "rate_limited" },
          ipAddress,
          userAgent,
        },
      });
      return null;
    }

    const user = await tx.user.findUnique({
      where: { email },
      select: { id: true, status: true, fullName: true },
    });
    if (!user || user.status !== "ACTIVE") {
      await tx.auditLog.create({
        data: {
          action: "auth.password_reset_requested",
          actorId: user?.id,
          entityType: "User",
          entityId: user?.id,
          after: { email, outcome: user ? "account_not_active" : "unknown_email" },
          ipAddress,
          userAgent,
        },
      });
      return null;
    }

    const rawToken = randomBytes(32).toString("hex");
    const tokenHash = hashPasswordResetToken(rawToken);
    const expires = new Date(Date.now() + PASSWORD_RESET_TTL_MS);
    const identifier = identifierFor(email);
    await tx.verificationToken.deleteMany({ where: { identifier } });
    await tx.verificationToken.create({ data: { identifier, token: tokenHash, expires } });
    const request = await tx.auditLog.create({
      data: {
        action: "auth.password_reset_requested",
        actorId: user.id,
        entityType: "User",
        entityId: user.id,
        after: { email, outcome: "link_issued", expiresAt: expires.toISOString() },
        ipAddress,
        userAgent,
      },
    });
    return { user, rawToken, tokenHash, requestId: request.id };
  });
}

export async function requestPasswordReset(
  input: RequestPasswordResetInput,
  meta: PasswordResetRequestMeta,
): Promise<{ message: string }> {
  const parsed = requestPasswordResetSchema.safeParse(input);
  if (!parsed.success) return { message: PASSWORD_RESET_GENERIC_MESSAGE };

  const email = parsed.data.email.trim().toLowerCase();
  const issued = await issueResetToken(email, meta);
  if (!issued) return { message: PASSWORD_RESET_GENERIC_MESSAGE };

  const { user, rawToken, tokenHash } = issued;
  const { ipAddress, userAgent } = meta;
  const baseUrl = (process.env.AUTH_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  const resetLink = `${baseUrl}/reset-password?token=${rawToken}`;

  const emailed = await sendMail({
    to: email,
    subject: "Reset your BLA Logistics password",
    text: [
      `Hello ${user.fullName},`,
      "",
      "We received a request to reset the password for your BLA Logistics account.",
      "Open the link below to choose a new password. It expires in 1 hour and works only once:",
      "",
      resetLink,
      "",
      "If you did not request this, ignore this email — your password will not change.",
      "",
      "BLA Logistics",
    ].join("\n"),
    html: [
      `<p>Hello ${escapeHtml(user.fullName)},</p>`,
      `<p>We received a request to reset the password for your BLA Logistics account.</p>`,
      `<p><a href="${resetLink}">Choose a new password</a> — this link expires in 1 hour and works only once.</p>`,
      `<p>If you did not request this, ignore this email — your password will not change.</p>`,
      `<p>BLA Logistics</p>`,
    ].join("\n"),
  });

  if (!emailed) {
    // A later request may already have replaced this token. Revoke only
    // this one, even if creating the delivery alert subsequently fails.
    await prisma.verificationToken.deleteMany({
      where: { identifier: identifierFor(email), token: tokenHash },
    });
    await prisma.$transaction(async (tx) => {
      const adminIds = await userIdsWithRoles(tx, ["SUPER_ADMIN", "ADMIN"]);
      await notifyUsersInTx(tx, adminIds, {
        category: "GENERAL",
        title: "Password reset requested",
        body:
          `${user.fullName} (${email}) requested a password reset, and the reset ` +
          "email could not be sent. Check mail delivery and ask the user to request a new link.",
        entityType: "User",
        entityId: user.id,
        dedupeKey: `password-reset-delivery:${issued.requestId}`,
        channels: ["IN_APP"],
      });
    });
  }

  await prisma.auditLog.create({
    data: {
      actorId: user.id,
      action: "auth.password_reset_delivery",
      entityType: "User",
      entityId: user.id,
      after: { email, outcome: emailed ? "email_sent" : "admin_fallback" },
      ipAddress,
      userAgent,
    },
  });

  return { message: PASSWORD_RESET_GENERIC_MESSAGE };
}

export const resetPasswordSchema = z.object({
  token: z.string().min(1).max(200),
  newPassword: newPasswordSchema,
});
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;

const INVALID_TOKEN_MESSAGE =
  "This reset link is invalid or has expired. Please request a new link.";

/**
 * Redeem a reset token: set the new password (bcrypt cost 12, same
 * policy as set-password), clear mustChangePassword and lockout state,
 * revoke ALL sessions, and consume the token — atomically, so the
 * link can never be replayed. MFA state is deliberately untouched.
 */
export async function resetPassword(
  input: ResetPasswordInput,
  meta: PasswordResetRequestMeta,
): Promise<{ reset: true }> {
  const parsed = resetPasswordSchema.safeParse(input);
  if (!parsed.success) {
    throw new DomainValidationError(parsed.error.issues[0]?.message ?? "Invalid input");
  }
  const tokenHash = hashPasswordResetToken(parsed.data.token.trim());
  const row = await prisma.verificationToken.findFirst({
    where: {
      token: tokenHash,
      identifier: { startsWith: "password-reset:" },
    },
  });
  if (!row || row.expires.getTime() <= Date.now()) {
    throw new DomainValidationError(INVALID_TOKEN_MESSAGE);
  }
  const email = row.identifier.slice("password-reset:".length);
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || user.status !== "ACTIVE") {
    throw new DomainValidationError(INVALID_TOKEN_MESSAGE);
  }
  if (user.passwordHash) {
    const sameAsCurrent = await compare(parsed.data.newPassword, user.passwordHash);
    if (sameAsCurrent) {
      throw new DomainValidationError(
        "New password must be different from the current password",
      );
    }
  }

  const passwordHash = await hash(parsed.data.newPassword, 12);
  await prisma.$transaction(async (tx) => {
    // Single use: claim the token inside the transaction. A racing
    // redemption deletes it first and this delete matches nothing.
    const claimed = await tx.verificationToken.deleteMany({
      where: { id: row.id, token: tokenHash, expires: { gt: new Date() } },
    });
    if (claimed.count === 0) {
      throw new DomainValidationError(INVALID_TOKEN_MESSAGE);
    }
    await tx.user.update({
      where: { id: user.id },
      data: {
        passwordHash,
        mustChangePassword: false,
        failedLoginAttempts: 0,
        lockedUntil: null,
        // MFA fields intentionally absent: reset never weakens MFA.
      },
    });
    await tx.session.deleteMany({ where: { userId: user.id } });
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: "auth.password_reset_completed",
        entityType: "User",
        entityId: user.id,
        after: { email },
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      },
    });
  });
  return { reset: true };
}
