import "server-only";

import { createHash, randomBytes } from "node:crypto";

import { compare, hash } from "bcryptjs";
import { z } from "zod";

import { prisma } from "@/lib/db/prisma";
import { DomainValidationError } from "@/lib/errors";
import { sendMail } from "@/lib/mailer";
import { notifyUsersInTx, userIdsWithRoles } from "@/server/services/notifications";
import { newPasswordSchema } from "@/server/services/users";

/**
 * Forgot-password flow (Meena, 2026-12-15).
 *
 * Delivery is email-primary: when SMTP is configured (src/lib/mailer)
 * the reset link is emailed directly to the user. If SMTP is disabled
 * or the send fails, the link falls back to every SUPER_ADMIN/ADMIN
 * as an in-app notification so the user is never stuck — an admin
 * shares it through a channel they trust. The requester only ever
 * sees one generic response, whether or not the account exists — no
 * enumeration, and timing is blunted with a dummy bcrypt compare
 * exactly like verifyCredentials.
 *
 * Token handling mirrors invitations: 32 random bytes, only the
 * SHA-256 hash is stored (VerificationToken, identifier
 * `password-reset:<email>`), 1-hour expiry, single use, and a new
 * request invalidates every earlier token for that email.
 *
 * Rate limit: max 3 requests per email per hour. Tokens themselves
 * cannot be counted (each request deletes the previous ones), so the
 * counter is the AuditLog: every request — known email, unknown
 * email, or rate-limited — writes one `auth.password_reset_requested`
 * row carrying the email in `after` (never the token). Counting those
 * rows in the last hour gives a per-email limit that also covers
 * addresses with no account, so the limit itself cannot be used to
 * probe which emails exist.
 *
 * Resetting never touches MFA: mfaEnabled / secret / watermark are
 * left exactly as they are, so a privileged account still faces the
 * TOTP challenge (or enrolment) at next login.
 */

export const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
export const PASSWORD_RESET_RATE_LIMIT = 3;
export const PASSWORD_RESET_RATE_WINDOW_MS = 60 * 60 * 1000;

/** The one response every requester sees, account or not. */
export const PASSWORD_RESET_GENERIC_MESSAGE =
  "If an account exists for that email, a reset link has been sent. Please check your email, or ask your administrator if it does not arrive.";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Dummy bcrypt hash (cost 12) so unknown-email requests cost the same
 *  compare as real ones — same timing discipline as authentication.ts. */
const DUMMY_HASH = "$2b$12$ZjhVh53BWy1oisBtzToUx.Ckzfy98BhdhQCOKonBg2cr0jaSCFrny";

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
 * Request a password reset. Always resolves with the generic message;
 * the only observable difference between a real and an unknown email
 * is invisible to the caller (a token + admin notifications are
 * created solely for an ACTIVE account under the rate limit).
 */
export async function requestPasswordReset(
  input: RequestPasswordResetInput,
  meta: PasswordResetRequestMeta,
): Promise<{ message: string }> {
  const parsed = requestPasswordResetSchema.safeParse(input);
  if (!parsed.success) {
    // Even malformed input gets the generic response shape; the form
    // validates format client-side, the service never leaks more.
    return { message: PASSWORD_RESET_GENERIC_MESSAGE };
  }
  const email = parsed.data.email.trim().toLowerCase();
  const { ipAddress, userAgent } = meta;

  const recentRequests = await prisma.auditLog.count({
    where: {
      action: "auth.password_reset_requested",
      createdAt: { gte: new Date(Date.now() - PASSWORD_RESET_RATE_WINDOW_MS) },
      after: { path: ["email"], equals: email },
    },
  });
  const rateLimited = recentRequests >= PASSWORD_RESET_RATE_LIMIT;

  const user = rateLimited
    ? null
    : await prisma.user.findUnique({ where: { email } });
  const eligible = user !== null && user.status === "ACTIVE";

  // Uniform timing: one bcrypt compare on every path.
  await compare(email, DUMMY_HASH);

  if (!eligible) {
    await prisma.auditLog.create({
      data: {
        actorId: user?.id ?? null,
        action: "auth.password_reset_requested",
        entityType: "User",
        entityId: user?.id ?? null,
        after: {
          email,
          outcome: rateLimited ? "rate_limited" : user ? "account_not_active" : "unknown_email",
        },
        ipAddress,
        userAgent,
      },
    });
    return { message: PASSWORD_RESET_GENERIC_MESSAGE };
  }

  const rawToken = randomBytes(32).toString("hex");
  const tokenHash = hashPasswordResetToken(rawToken);
  const expires = new Date(Date.now() + PASSWORD_RESET_TTL_MS);
  const baseUrl = (process.env.AUTH_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  const resetLink = `${baseUrl}/reset-password?token=${rawToken}`;

  await prisma.$transaction(async (tx) => {
    // A fresh request invalidates every earlier link for this email.
    await tx.verificationToken.deleteMany({
      where: { identifier: identifierFor(email) },
    });
    await tx.verificationToken.create({
      data: { identifier: identifierFor(email), token: tokenHash, expires },
    });
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: "auth.password_reset_requested",
        entityType: "User",
        entityId: user.id,
        after: { email, outcome: "link_issued", expiresAt: expires.toISOString() },
        ipAddress,
        userAgent,
      },
    });
  });

  // Email primary; admin notification only as fallback so the link
  // is not sprayed to every admin when the user got it directly.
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
    await prisma.$transaction(async (tx) => {
      const adminIds = await userIdsWithRoles(tx, ["SUPER_ADMIN", "ADMIN"]);
      await notifyUsersInTx(tx, adminIds, {
        category: "GENERAL",
        title: "Password reset requested",
        body:
          `${user.fullName} (${email}) requested a password reset, and the reset ` +
          `email could not be sent. Share this one-time link with them through a ` +
          `trusted channel; it expires in 1 hour and works only once: ${resetLink}`,
        entityType: "User",
        entityId: user.id,
        dedupeKey: `password-reset:${tokenHash}`,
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
      where: { id: row.id, token: tokenHash },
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
