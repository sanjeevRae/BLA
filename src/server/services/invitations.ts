import "server-only";

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import type { Prisma } from "@prisma/client";
import { hash as bcryptHash } from "bcryptjs";
import { z } from "zod";

import { prisma } from "@/lib/db/prisma";
import {
  AuthorizationError,
  hasPermission,
  requirePermission,
  type ActorContext,
} from "@/lib/auth/actor";
import { ConflictError, DomainValidationError, NotFoundError } from "@/lib/errors";
import { ROLE_CODES, ROLES } from "@/lib/permissions/catalog";
import { sendMail } from "@/lib/mailer";
import { cacheDelete } from "@/lib/cache";
import { notifyUsersInTx } from "@/server/services/notifications";
import { managesLocalVendor, requireLocalVendorInTx } from "@/server/services/vendors";
import { VENDOR_ROLES } from "@/lib/bookings/domain";
import {
  INVITATION_IP_FAILURE_LIMIT,
  INVITATION_IP_FAILURE_WINDOW_MS,
} from "@/lib/auth/login-guard";
import { newPasswordSchema } from "@/server/services/users";

/**
 * Invitation lifecycle (docs/security-architecture.md §5): operational
 * accounts are created by admins or by invitation with the role fixed by
 * the inviter — there is no public self-registration.
 *
 * The raw token is returned to the inviter exactly once; only its
 * SHA-256 hash is stored (UserInvitation.tokenHash). Acceptance is
 * single-use (status flips to ACCEPTED) and time-boxed (expiresAt).
 *
 * Phase 2 review hardening:
 * - P2-1: invitation rights are scoped. Only a company-wide user
 *   administrator (user.manage — Super Admin / Admin) may invite
 *   company roles or warehouse-less accounts. A scoped inviter (e.g. a
 *   Warehouse Admin holding user.invite) may invite WAREHOUSE_STAFF
 *   only, and only into a warehouse inside their own membership scope —
 *   previously a WA could mint a full ADMIN account for themselves.
 * - P2-2: an invitation can never become an account-takeover primitive.
 *   Creation rejects any email whose account already holds a password
 *   or any role (reactivation lives only in reactivateUser under
 *   user.manage), and acceptance refuses an existing account that holds
 *   a password or any role beyond the invited one. Acceptance completes
 *   only a brand-new account or a password-less, role-less shell.
 * - P2-5: acceptance flips PENDING → ACCEPTED with a conditional
 *   updateMany inside the transaction, so two parallel accepts of one
 *   token cannot both succeed.
 * Every denial writes an access.denied AuditLog row (§3.4), following
 * the WarehouseService pattern.
 */

async function auditInvitationDenied(
  actor: ActorContext,
  attempted: { warehouseId?: string | null; email?: string; reason: string },
): Promise<void> {
  await prisma.auditLog.create({
    data: {
      actorId: actor.userId,
      actorRole: actor.primaryRole,
      action: "access.denied",
      entityType: "UserInvitation",
      warehouseId: attempted.warehouseId ?? null,
      after: {
        reason: attempted.reason,
        ...(attempted.email ? { email: attempted.email } : {}),
      },
    },
  });
}

/** requirePermission("user.invite") + an audit row when it is missing. */
async function requireInvitePermission(actor: ActorContext): Promise<void> {
  try {
    requirePermission(actor, "user.invite");
  } catch (error) {
    if (error instanceof AuthorizationError) {
      await auditInvitationDenied(actor, { reason: "missing_permission:user.invite" });
    }
    throw error;
  }
}

/**
 * Company-wide inviters hold user.manage (Super Admin / Admin). Anyone
 * else holding user.invite (Warehouse Admin, Vendor) is a scoped
 * inviter, confined by P2-1 to staff invitations inside their scope.
 */
function isCompanyWideInviter(actor: ActorContext): boolean {
  return hasPermission(actor, "user.manage");
}


/** Human role name for email/notification copy. */
function roleDisplayName(roleCode: string): string {
  return ROLES.find((r) => r.code === roleCode)?.name ?? roleCode;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function invitationAcceptLink(rawToken: string): string {
  const baseUrl = (process.env.AUTH_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  return `${baseUrl}/accept-invitation?token=${rawToken}`;
}

/**
 * Email the accept link to the invitee (SMTP via src/lib/mailer).
 * Returns false when SMTP is disabled or the send fails — callers
 * surface the copyable link instead; email failure NEVER fails the
 * invitation operation itself.
 */
async function sendInvitationEmail(input: {
  email: string;
  roleCode: string;
  rawToken: string;
  expiresAt: Date;
  invitedByName: string;
}): Promise<boolean> {
  const link = invitationAcceptLink(input.rawToken);
  const roleName = roleDisplayName(input.roleCode);
  const expiry = input.expiresAt.toUTCString();
  return sendMail({
    to: input.email,
    subject: "You are invited to BLA Logistics",
    text: [
      "Hello,",
      "",
      `${input.invitedByName} has invited you to join BLA Logistics as ${roleName}.`,
      "Open the link below to create your account and choose a password.",
      `It expires on ${expiry} and works only once:`,
      "",
      link,
      "",
      "If you were not expecting this invitation, ignore this email — no account will be created.",
      "",
      "BLA Logistics",
    ].join("\n"),
    html: [
      `<p>Hello,</p>`,
      `<p>${escapeHtml(input.invitedByName)} has invited you to join BLA Logistics as <strong>${escapeHtml(roleName)}</strong>.</p>`,
      `<p><a href="${link}">Accept the invitation and create your account</a> — this link expires on ${escapeHtml(expiry)} and works only once.</p>`,
      `<p>If you were not expecting this invitation, ignore this email — no account will be created.</p>`,
      `<p>BLA Logistics</p>`,
    ].join("\n"),
  });
}

/** Audit one delivery outcome (never the token/link itself). */
async function auditInvitationDelivery(
  actor: ActorContext,
  invitation: { id: string; warehouseId: string | null; email: string },
  outcome: "email_sent" | "email_failed" | "approvers_notified" | "approvers_reminded",
  extra?: Record<string, unknown>,
): Promise<void> {
  await prisma.auditLog.create({
    data: {
      actorId: actor.userId,
      actorRole: actor.primaryRole,
      action: "user.invitation_delivery",
      entityType: "UserInvitation",
      entityId: invitation.id,
      warehouseId: invitation.warehouseId,
      after: { email: invitation.email, outcome, ...(extra ?? {}) },
    },
  });
}

/**
 * Notify ALL active Super Admins (never the inviter) that an
 * invitation waits for Super Admin approval: in-app notification
 * (feeds the shell bell badge) AND an approval-needed email linking
 * to the Super Admin users page. Best-effort: a notification/email
 * failure must never fail creation or resend.
 */
async function notifyApprovers(
  actor: ActorContext,
  invitation: { id: string; email: string; roleCode: string; invitedById: string },
  reminder: boolean,
): Promise<{ inApp: number; emailed: number; approverCount: number }> {
  const result = { inApp: 0, emailed: 0, approverCount: 0 };
  try {
    const rows = await prisma.userRole.findMany({
      where: { role: { code: "SUPER_ADMIN" }, user: { status: "ACTIVE" } },
      select: { userId: true, user: { select: { email: true } } },
    });
    const approvers = new Map<string, string>();
    for (const row of rows) {
      if (row.userId !== invitation.invitedById) approvers.set(row.userId, row.user.email);
    }
    result.approverCount = approvers.size;
    if (approvers.size === 0) return result;
    result.inApp = await notifyUsersInTx(prisma, [...approvers.keys()], {
      category: "GENERAL",
      title: reminder
        ? "Reminder: invitation approval needed"
        : "Invitation approval needed",
      body:
        `${actor.fullName} invited ${invitation.email} as ` +
        `${roleDisplayName(invitation.roleCode)}. A Super Admin must approve ` +
        `it in Users & Roles before the invitee is emailed the accept link.`,
      entityType: "UserInvitation",
      entityId: invitation.id,
      dedupeKey: reminder
        ? `invitation-approval-reminder:${invitation.id}:${Date.now()}`
        : `invitation-approval:${invitation.id}`,
      channels: ["IN_APP"],
    });
    // Bell badge reads a 10s-cached unread count; drop it so the
    // approval shows on the next shell load, not up to 10s later.
    for (const userId of approvers.keys()) cacheDelete(`unread:${userId}`);
    const baseUrl = (process.env.AUTH_URL ?? "http://localhost:3000").replace(/\/+$/, "");
    const usersLink = `${baseUrl}/super-admin/users`;
    for (const email of approvers.values()) {
      const sent = await sendMail({
        to: email,
        subject: reminder
          ? "Reminder: invitation approval needed — BLA Logistics"
          : "Invitation approval needed — BLA Logistics",
        text: [
          "Hello,",
          "",
          `${actor.fullName} invited ${invitation.email} to join BLA Logistics as ${roleDisplayName(invitation.roleCode)}.`,
          "Admin invitations need Super Admin approval. The invitee has not been emailed yet.",
          "",
          `Review and approve or reject it here: ${usersLink}`,
          "",
          "BLA Logistics",
        ].join("\n"),
        html: [
          `<p>Hello,</p>`,
          `<p>${escapeHtml(actor.fullName)} invited <strong>${escapeHtml(invitation.email)}</strong> to join BLA Logistics as <strong>${escapeHtml(roleDisplayName(invitation.roleCode))}</strong>.</p>`,
          `<p>Admin invitations need Super Admin approval. The invitee has not been emailed yet.</p>`,
          `<p><a href="${usersLink}">Review and approve or reject it in Users &amp; Roles</a></p>`,
          `<p>BLA Logistics</p>`,
        ].join("\n"),
      });
      if (sent) result.emailed += 1;
    }
  } catch {
    // Best-effort: approval queue in the UI remains the source of truth.
  }
  return result;
}

/** Notify the inviter (in-app + email, best-effort) of a decision. */
async function notifyInviterOfDecision(
  actor: ActorContext,
  invitation: InvitationRow,
  decision: "approved" | "rejected",
  reason?: string | null,
): Promise<void> {
  try {
    await notifyUsersInTx(prisma, [invitation.invitedById], {
      category: "GENERAL",
      title: `Invitation ${decision}`,
      body:
        `Your invitation for ${invitation.email} as ${roleDisplayName(invitation.role.code)} ` +
        `was ${decision} by ${actor.fullName}.` +
        (decision === "approved"
          ? " The accept link has been emailed to the invitee."
          : reason
            ? ` Reason: ${reason}`
            : ""),
      entityType: "UserInvitation",
      entityId: invitation.id,
      dedupeKey: `invitation-${decision}:${invitation.id}`,
      channels: ["IN_APP"],
    });
    cacheDelete(`unread:${invitation.invitedById}`);
    await sendMail({
      to: invitation.invitedBy.email,
      subject: `Invitation ${decision} — BLA Logistics`,
      text: [
        "Hello,",
        "",
        `Your invitation for ${invitation.email} as ${roleDisplayName(invitation.role.code)} was ${decision} by ${actor.fullName}.`,
        ...(decision === "approved"
          ? ["The accept link has been emailed to the invitee."]
          : reason
            ? [`Reason: ${reason}`]
            : []),
        "",
        "BLA Logistics",
      ].join("\n"),
    });
  } catch {
    // Best-effort only.
  }
}

const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function hashInvitationToken(rawToken: string): string {
  return createHash("sha256").update(rawToken).digest("hex");
}

export const createInvitationSchema = z.object({
  email: z.string().email().max(254),
  roleCode: z.enum(ROLE_CODES),
  warehouseId: z.string().uuid().optional().nullable(),
  /** Vendor-scoped invitation (Phase 3): the invitee joins this vendor
   *  organisation with `vendorRole` on acceptance. */
  vendorId: z.string().uuid().optional().nullable(),
  vendorRole: z.enum(VENDOR_ROLES).optional().nullable(),
});
export type CreateInvitationInput = z.infer<typeof createInvitationSchema>;

export interface CreatedInvitation {
  invitationId: string;
  email: string;
  roleCode: string;
  vendorId: string | null;
  /** PENDING, or PENDING_APPROVAL when an Admin invites (any role). */
  status: string;
  /** The raw token — shown to the inviter once, never stored. */
  token: string;
  expiresAt: string;
  /** True when the accept link was emailed to the invitee. Always
   *  false for PENDING_APPROVAL (emailed only after approval). */
  emailSent: boolean;
}

/** Privileged roles (only a Super Admin may invite a Super Admin).
 *  Approval policy itself is inviter-based, not role-based — see
 *  createInvitation (Meena policy 2026-12-15). */
export const PRIVILEGED_INVITATION_ROLES: ReadonlySet<string> = new Set([
  "SUPER_ADMIN",
  "ADMIN",
]);

export async function createInvitation(
  actor: ActorContext,
  input: CreateInvitationInput,
): Promise<CreatedInvitation> {
  await requireInvitePermission(actor);
  const parsed = createInvitationSchema.safeParse(input);
  if (!parsed.success) {
    throw new DomainValidationError(parsed.error.issues[0]?.message ?? "Invalid input");
  }
  const email = parsed.data.email.trim().toLowerCase();
  const roleCode = parsed.data.roleCode;

  // Only a Super Admin can invite another Super Admin (matrix §3
  // footnote: Admin cannot manage Super Admin accounts).
  if (roleCode === "SUPER_ADMIN" && actor.primaryRole !== "SUPER_ADMIN") {
    await auditInvitationDenied(actor, {
      email,
      warehouseId: parsed.data.warehouseId ?? null,
      reason: "super_admin_invite_requires_super_admin",
    });
    throw new AuthorizationError("Only a Super Admin can invite a Super Admin");
  }

  // Phase 3 vendor scoping: a vendor-scoped invitation is authorised
  // either by a company-wide inviter, or by the OWNER of that very
  // vendor inviting into their own organisation (matrix §3 footnote:
  // a Vendor Owner may invite users only inside their own vendor).
  let vendorInviteId: string | null = null;
  let vendorInviteRole: string | null = null;
  if (parsed.data.vendorId) {
    if (parsed.data.warehouseId) {
      throw new DomainValidationError(
        "An invitation cannot be both warehouse- and vendor-scoped",
      );
    }
    if (roleCode !== "VENDOR") {
      throw new DomainValidationError("A vendor-scoped invitation must be for the VENDOR role");
    }
    const vendor = await prisma.vendor.findUnique({ where: { id: parsed.data.vendorId } });
    if (!vendor) throw new NotFoundError("Vendor not found for invitation");
    const ownVendorOwner =
      actor.vendorId === vendor.id && actor.vendorRole === "OWNER";
    if (!isCompanyWideInviter(actor) && !ownVendorOwner && !await managesLocalVendor(actor, vendor.id)) {
      await auditInvitationDenied(actor, {
        email,
        reason: "vendor_invite_out_of_scope",
      });
      throw new AuthorizationError(
        "Only an administrator or the vendor's OWNER can invite users into a vendor",
      );
    }
    vendorInviteId = vendor.id;
    // P3-9: an unspecified sub-role defaults to the least-privileged
    // booking role — OWNER must always be granted explicitly.
    vendorInviteRole = parsed.data.vendorRole ?? "BOOKING_STAFF";
  }

  // P2-1: scoped inviters (no user.manage) may invite WAREHOUSE_STAFF
  // only, and only into a warehouse inside their own membership scope.
  // Inviting a company role (ADMIN, FINANCE, SUPPORT, VENDOR, CUSTOMER,
  // …) or a warehouse-less account requires a company-wide inviter.
  // (Vendor-scoped invitations were authorised separately above.)
  if (!isCompanyWideInviter(actor) && !vendorInviteId) {
    if (roleCode !== "WAREHOUSE_STAFF") {
      await auditInvitationDenied(actor, {
        email,
        warehouseId: parsed.data.warehouseId ?? null,
        reason: `scoped_invite_role:${roleCode}`,
      });
      throw new AuthorizationError(
        "Warehouse-scoped inviters can only invite Warehouse Staff into their own warehouse",
      );
    }
    if (!parsed.data.warehouseId || !actor.warehouseIds.includes(parsed.data.warehouseId)) {
      await auditInvitationDenied(actor, {
        email,
        warehouseId: parsed.data.warehouseId ?? null,
        reason: "scoped_invite_warehouse_out_of_scope",
      });
      throw new AuthorizationError(
        "Warehouse-scoped inviters can only invite staff into their own warehouse",
      );
    }
  }

  const role = await prisma.role.findUnique({ where: { code: roleCode } });
  if (!role) throw new DomainValidationError(`Unknown role: ${roleCode}`);

  let warehouseId: string | null = null;
  if (parsed.data.warehouseId) {
    const warehouse = await prisma.warehouse.findUnique({
      where: { id: parsed.data.warehouseId },
    });
    if (!warehouse) throw new NotFoundError("Warehouse not found for invitation");
    if (!["WAREHOUSE_ADMIN", "WAREHOUSE_STAFF", "RIDER", "LINEHAUL_DRIVER"].includes(roleCode)) {
      throw new DomainValidationError(
        "A warehouse-scoped invitation must be for a warehouse role",
      );
    }
    warehouseId = warehouse.id;
  }

  // P2-2: an invitation must never reset an established account. Any
  // existing account that already holds a password OR any role is
  // rejected — suspended/deactivated admins included. Reactivating such
  // an account is reactivateUser's job, under user.manage.
  const existingUser = await prisma.user.findUnique({
    where: { email },
    include: { roles: true },
  });
  if (existingUser && (existingUser.passwordHash || existingUser.roles.length > 0)) {
    await auditInvitationDenied(actor, {
      email,
      warehouseId,
      reason: "invitation_existing_account",
    });
    throw new ConflictError(
      `${email} already has an account — manage it from the Users module instead of inviting`,
    );
  }
  // A live PENDING_APPROVAL invitation blocks a duplicate exactly like
  // a PENDING one — otherwise a second privileged invitation could be
  // minted while the first still waits for its approver.
  const pending = await prisma.userInvitation.findFirst({
    where: {
      email,
      status: { in: ["PENDING", "PENDING_APPROVAL"] },
      expiresAt: { gt: new Date() },
    },
  });
  if (pending) {
    throw new ConflictError(`A pending invitation already exists for ${email}`);
  }

  // Approval policy (Meena, 2026-12-15): a Super Admin's invitation
  // is auto-approved immediately for ANY role and the accept link is
  // emailed at once. ANY invitation created by an Admin — every
  // role, not only privileged ones — lands in PENDING_APPROVAL and
  // only becomes PENDING when a Super Admin approves it; the invitee
  // is not emailed before approval. Scoped inviters (Warehouse
  // Admin inviting own-warehouse staff, Vendor Owner inviting into
  // own vendor) are unchanged: PENDING immediately.
  const autoApproved = actor.primaryRole === "SUPER_ADMIN";
  const pendingApproval = actor.primaryRole === "ADMIN";
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);
  const invitation = await prisma.$transaction(async tx => {
    if (vendorInviteId && !isCompanyWideInviter(actor) &&
        !(actor.vendorId === vendorInviteId && actor.vendorRole === "OWNER")) {
      await requireLocalVendorInTx(tx, actor, vendorInviteId);
    }
    const invitation = await tx.userInvitation.create({
      data: {
        email,
        roleId: role.id,
        warehouseId,
        vendorId: vendorInviteId,
        vendorRole: vendorInviteRole,
        tokenHash: hashInvitationToken(token),
        invitedById: actor.userId,
        expiresAt,
        status: pendingApproval ? "PENDING_APPROVAL" : "PENDING",
      },
    });
    await tx.auditLog.create({
      data: {
        actorId: actor.userId,
        actorRole: actor.primaryRole,
        action: "user.invited",
        entityType: "UserInvitation",
        entityId: invitation.id,
        warehouseId,
        after: {
          email,
          roleCode: parsed.data.roleCode,
          ...(vendorInviteId ? { vendorId: vendorInviteId, vendorRole: vendorInviteRole } : {}),
          expiresAt: expiresAt.toISOString(),
          ...(pendingApproval ? { pendingApproval: true, reason: "admin_invite_requires_super_admin_approval" } : {}),
          ...(autoApproved ? { auto_approved_by_super_admin: true } : {}),
        },
      },
    });
    return invitation;
  });
  let emailSent = false;
  if (pendingApproval) {
    // Waiting for Super Admin approval: the invitee is NOT emailed
    // yet. Super Admins get an in-app notification instead.
    const notified = await notifyApprovers(
      actor,
      { id: invitation.id, email, roleCode, invitedById: actor.userId },
      false,
    );
    await auditInvitationDelivery(
      actor,
      { id: invitation.id, warehouseId, email },
      "approvers_notified",
      { ...notified },
    );
  } else {
    emailSent = await sendInvitationEmail({
      email,
      roleCode,
      rawToken: token,
      expiresAt,
      invitedByName: actor.fullName,
    });
    await auditInvitationDelivery(
      actor,
      { id: invitation.id, warehouseId, email },
      emailSent ? "email_sent" : "email_failed",
      autoApproved ? { auto_approved_by_super_admin: true } : undefined,
    );
  }
  return {
    invitationId: invitation.id,
    email,
    roleCode: parsed.data.roleCode,
    vendorId: vendorInviteId,
    status: invitation.status,
    token,
    expiresAt: expiresAt.toISOString(),
    emailSent,
  };
}

/** The one generic redemption refusal: unknown, used, throttled and
 *  account-conflict redemptions are indistinguishable to the caller. */
export const INVITATION_GENERIC_REFUSAL =
  "Invitation is invalid or has already been used";

/** Optional request metadata for redemption (Phase 2 V2 rate limit).
 *  `ipAddress` comes from the trusted forwarding header (see
 *  src/lib/auth/client-ip.ts). When no IP is present the limiter is
 *  inert — exactly like the login / tracking per-IP throttles. */
export interface AcceptInvitationMeta {
  ipAddress?: string | null;
}

/** True when the IP has exhausted its failed-redemption budget. */
async function isInvitationIpBudgetExceeded(
  ipAddress: string | null | undefined,
): Promise<boolean> {
  if (!ipAddress) return false;
  const failures = await prisma.invitationAttempt.count({
    where: {
      ipAddress,
      succeeded: false,
      createdAt: { gt: new Date(Date.now() - INVITATION_IP_FAILURE_WINDOW_MS) },
    },
  });
  return failures >= INVITATION_IP_FAILURE_LIMIT;
}

/** Record one redemption attempt. Only ever called when an IP is
 *  present; a bookkeeping failure must never mask the redemption
 *  outcome itself, so write errors are swallowed. */
async function recordInvitationAttempt(
  tokenHash: string,
  succeeded: boolean,
  ipAddress: string | null | undefined,
): Promise<void> {
  if (!ipAddress) return;
  try {
    await prisma.invitationAttempt.create({
      data: { tokenHash, succeeded, ipAddress },
    });
  } catch {
    // Best-effort forensics — the caller's result stands.
  }
}

export const acceptInvitationSchema = z.object({
  token: z.string().min(32).max(256),
  fullName: z.string().min(2).max(120),
  password: newPasswordSchema,
});
export type AcceptInvitationInput = z.infer<typeof acceptInvitationSchema>;

export interface AcceptedInvitation {
  userId: string;
  email: string;
  roleCode: string;
}

/**
 * Accept an invitation: verify the token (hash lookup + constant-time
 * compare), enforce single-use and expiry, then create/activate the
 * account with the invitee-chosen password, grant the fixed role (and
 * the warehouse membership, when the invitation was warehouse-scoped),
 * mark the invitation used, and audit the acceptance.
 */
export async function acceptInvitation(
  input: AcceptInvitationInput,
  meta?: AcceptInvitationMeta,
): Promise<AcceptedInvitation> {
  const parsed = acceptInvitationSchema.safeParse(input);
  if (!parsed.success) {
    throw new DomainValidationError(parsed.error.issues[0]?.message ?? "Invalid input");
  }
  const ipAddress = meta?.ipAddress ?? null;
  const tokenHash = hashInvitationToken(parsed.data.token);
  // Phase 2 V2 rate limit: the per-IP failure budget is checked
  // BEFORE the token lookup, following the tracking-access
  // philosophy — an exhausted IP is refused with the SAME generic
  // message as an invalid token (never a distinguishable throttle
  // error), and the limiter's own refusal writes no attempt row, so
  // the budget decays with its window. With no IP the limiter is
  // inert and behaviour is identical to before.
  if (await isInvitationIpBudgetExceeded(ipAddress)) {
    throw new DomainValidationError(INVITATION_GENERIC_REFUSAL);
  }
  const invitation = await prisma.userInvitation.findUnique({
    where: { tokenHash },
    include: { role: true },
  });
  if (!invitation) {
    await recordInvitationAttempt(tokenHash, false, ipAddress);
    throw new DomainValidationError(INVITATION_GENERIC_REFUSAL);
  }
  // Constant-time confirmation of the stored hash (defence in depth on
  // top of the unique lookup).
  const stored = Buffer.from(invitation.tokenHash, "hex");
  const presented = Buffer.from(tokenHash, "hex");
  if (stored.length !== presented.length || !timingSafeEqual(stored, presented)) {
    await recordInvitationAttempt(tokenHash, false, ipAddress);
    throw new DomainValidationError(INVITATION_GENERIC_REFUSAL);
  }
  if (invitation.status !== "PENDING") {
    await recordInvitationAttempt(tokenHash, false, ipAddress);
    throw new DomainValidationError(INVITATION_GENERIC_REFUSAL);
  }
  if (invitation.expiresAt.getTime() <= Date.now()) {
    // Conditional flip: never overwrite a concurrent ACCEPTED (or
    // a resend's fresh token) with EXPIRED from this stale snapshot.
    await prisma.userInvitation.updateMany({
      where: { id: invitation.id, tokenHash, status: "PENDING" },
      data: { status: "EXPIRED" },
    });
    await recordInvitationAttempt(tokenHash, false, ipAddress);
    // Security review F-4: expired tokens refuse with the SAME
    // generic message as every other refusal class — a distinct
    // "has expired" message was an oracle distinguishing token
    // states. The status flip above still records the expiry.
    throw new DomainValidationError(INVITATION_GENERIC_REFUSAL);
  }

  const passwordHash = await bcryptHash(parsed.data.password, 12);
  let result: AcceptedInvitation;
  try {
    result = await prisma.$transaction(async (tx) => {
    // P2-5: claim the invitation atomically. The pre-transaction PENDING
    // check above is only a fast path — under two parallel accepts, the
    // conditional flip is what guarantees exactly one winner: the loser
    // observes count 0 and the whole transaction rolls back.
    // The claim re-binds the exact token and expiry at write time:
    // a resend rotating tokenHash, a revoke, or the expiry passing
    // between the snapshot check and this transaction (bcrypt
    // hashing above takes real time) all make the claim miss
    // instead of accepting on stale facts.
    const claimed = await tx.userInvitation.updateMany({
      where: {
        id: invitation.id,
        tokenHash,
        status: "PENDING",
        expiresAt: { gt: new Date() },
      },
      data: { status: "ACCEPTED", acceptedAt: new Date() },
    });
    if (claimed.count !== 1) {
      throw new DomainValidationError("Invitation is invalid or has already been used");
    }

    const existing = await tx.user.findUnique({
      where: { email: invitation.email },
      include: { roles: true },
    });
    // P2-2 (acceptance side): never reset an established account. An
    // existing account may be completed only when it is a shell — no
    // password set and no role beyond the invited one. Anything else
    // means this invitation was aimed at a real account (e.g. a
    // suspended admin); refuse with the generic message so the response
    // does not leak the account's state.
    if (
      existing &&
      (existing.passwordHash ||
        existing.roles.some((r) => r.roleId !== invitation.roleId))
    ) {
      throw new DomainValidationError("Invitation is invalid or has already been used");
    }
    const user = existing
      ? await tx.user.update({
          where: { id: existing.id },
          data: {
            passwordHash,
            status: "ACTIVE",
            emailVerifiedAt: new Date(),
            mustChangePassword: false,
            failedLoginAttempts: 0,
            lockedUntil: null,
          },
        })
      : await tx.user.create({
          data: {
            email: invitation.email,
            fullName: parsed.data.fullName,
            passwordHash,
            status: "ACTIVE",
            emailVerifiedAt: new Date(),
          },
        });

    await tx.userRole.upsert({
      where: { userId_roleId: { userId: user.id, roleId: invitation.roleId } },
      update: {},
      create: {
        userId: user.id,
        roleId: invitation.roleId,
        assignedById: invitation.invitedById,
      },
    });

    if (invitation.warehouseId) {
      const alreadyMember = await tx.warehouseMembership.findFirst({
        where: { userId: user.id, warehouseId: invitation.warehouseId, revokedAt: null },
      });
      if (!alreadyMember) {
        const membershipCount = await tx.warehouseMembership.count({
          where: { userId: user.id, revokedAt: null },
        });
        await tx.warehouseMembership.create({
          data: {
            userId: user.id,
            warehouseId: invitation.warehouseId,
            roleId: invitation.roleId,
            isPrimary: membershipCount === 0,
            assignedById: invitation.invitedById,
          },
        });
      }
    }

    if (invitation.vendorId) {
      // Vendor-scoped invitation: link the new account into the vendor
      // organisation with the inviter-fixed sub-role (Phase 3).
      await tx.vendorUser.upsert({
        where: { vendorId_userId: { vendorId: invitation.vendorId, userId: user.id } },
        update: { isActive: true, vendorRole: invitation.vendorRole ?? "BOOKING_STAFF" },
        create: {
          vendorId: invitation.vendorId,
          userId: user.id,
          vendorRole: invitation.vendorRole ?? "BOOKING_STAFF",
          invitedById: invitation.invitedById,
        },
      });
    }

    await tx.auditLog.create({
      data: {
        actorId: user.id,
        actorRole: invitation.role.code,
        action: "user.invitation_accepted",
        entityType: "UserInvitation",
        entityId: invitation.id,
        warehouseId: invitation.warehouseId,
        after: {
          email: invitation.email,
          roleCode: invitation.role.code,
          ...(invitation.vendorId ? { vendorId: invitation.vendorId } : {}),
        },
      },
    });
      return { userId: user.id, email: user.email, roleCode: invitation.role.code };
    });
  } catch (error) {
    // In-transaction generic refusals (the P2-5 claim race loser,
    // the P2-2 established-account guard) rolled back with the
    // transaction — record the failed attempt outside it.
    if (
      error instanceof DomainValidationError &&
      error.message === INVITATION_GENERIC_REFUSAL
    ) {
      await recordInvitationAttempt(tokenHash, false, ipAddress);
    }
    throw error;
  }
  await recordInvitationAttempt(tokenHash, true, ipAddress);
  return result;
}

// ---------------------------------------------------------------------------
// Phase 6 (V2): invitation reads, four-eyes approval, and revocation
// ---------------------------------------------------------------------------

export interface InvitationView {
  id: string;
  email: string;
  roleCode: string;
  warehouseId: string | null;
  vendorId: string | null;
  vendorRole: string | null;
  status: string;
  invitedById: string;
  invitedByName: string;
  invitedByEmail: string;
  approvedById: string | null;
  approvedAt: string | null;
  rejectedById: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  expiresAt: string;
  acceptedAt: string | null;
  createdAt: string;
}

const invitationInclude = {
  role: true,
  invitedBy: { select: { id: true, fullName: true, email: true } },
} as const;

type InvitationRow = Prisma.UserInvitationGetPayload<{ include: typeof invitationInclude }>;

function toInvitationView(row: InvitationRow): InvitationView {
  return {
    id: row.id,
    email: row.email,
    roleCode: row.role.code,
    warehouseId: row.warehouseId,
    vendorId: row.vendorId,
    vendorRole: row.vendorRole,
    status: row.status,
    invitedById: row.invitedById,
    invitedByName: row.invitedBy.fullName,
    invitedByEmail: row.invitedBy.email,
    approvedById: row.approvedById,
    approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
    rejectedById: row.rejectedById,
    rejectedAt: row.rejectedAt ? row.rejectedAt.toISOString() : null,
    rejectionReason: row.rejectionReason,
    expiresAt: row.expiresAt.toISOString(),
    acceptedAt: row.acceptedAt ? row.acceptedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export interface ListInvitationsFilters {
  status?: string;
  search?: string;
  page?: number;
  pageSize?: number;
}

export interface ListInvitationsResult {
  items: InvitationView[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

/**
 * Read invitations (user.invite or user.manage). Company-wide inviters
 * (user.manage — Super Admin / Admin) see every invitation; scoped
 * inviters see only invitations into warehouses they are members of.
 * The approval queue is this list with status = "PENDING_APPROVAL".
 * The token hash is never projected.
 */
export async function listInvitations(
  actor: ActorContext,
  filters: ListInvitationsFilters = {},
): Promise<ListInvitationsResult> {
  if (!hasPermission(actor, "user.manage") && !hasPermission(actor, "user.invite")) {
    await auditInvitationDenied(actor, { reason: "missing_permission:user.invite" });
    throw new AuthorizationError("Missing required permission: user.invite");
  }
  const page = Math.max(1, Math.floor(filters.page ?? 1) || 1);
  const pageSize = Math.min(100, Math.max(1, Math.floor(filters.pageSize ?? 25) || 25));

  const where: Prisma.UserInvitationWhereInput = {};
  if (!isCompanyWideInviter(actor)) {
    where.warehouseId = { in: actor.warehouseIds };
  }
  if (filters.status) where.status = filters.status;
  if (filters.search?.trim()) {
    where.email = { contains: filters.search.trim(), mode: "insensitive" };
  }

  const [total, rows] = await Promise.all([
    prisma.userInvitation.count({ where }),
    prisma.userInvitation.findMany({
      where,
      include: invitationInclude,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ]);
  return {
    items: rows.map(toInvitationView),
    total,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
}

async function auditInvitationActionDenied(
  actor: ActorContext,
  invitation: { id: string; warehouseId: string | null },
  reason: string,
): Promise<void> {
  await prisma.auditLog.create({
    data: {
      actorId: actor.userId,
      actorRole: actor.primaryRole,
      action: "access.denied",
      entityType: "UserInvitation",
      entityId: invitation.id,
      warehouseId: invitation.warehouseId,
      after: { reason },
    },
  });
}

/**
 * Shared approval gate for approve/reject: only a Super Admin may
 * decide an Admin-created invitation (Meena policy 2026-12-15), and
 * the inviter can never approve their own (refused and audited).
 */
async function loadApprovableInvitation(
  actor: ActorContext,
  invitationId: string,
): Promise<InvitationRow> {
  try {
    requirePermission(actor, "user.manage");
  } catch (error) {
    if (error instanceof AuthorizationError) {
      await auditInvitationDenied(actor, { reason: "missing_permission:user.manage" });
    }
    throw error;
  }
  const invitation = await prisma.userInvitation.findUnique({
    where: { id: invitationId },
    include: invitationInclude,
  });
  if (!invitation) throw new NotFoundError(`Invitation not found: ${invitationId}`);
  if (invitation.invitedById === actor.userId) {
    await auditInvitationActionDenied(actor, invitation, "invitation_self_approval");
    throw new DomainValidationError(
      "You cannot approve or reject your own invitation — a Super Admin must approve it",
    );
  }
  if (actor.primaryRole !== "SUPER_ADMIN") {
    await auditInvitationActionDenied(
      actor,
      invitation,
      "approval_requires_super_admin",
    );
    throw new AuthorizationError(
      "Only a Super Admin can approve an invitation",
    );
  }
  if (invitation.status !== "PENDING_APPROVAL") {
    throw new DomainValidationError(
      `Invitation is ${invitation.status} — only PENDING_APPROVAL invitations can be decided`,
    );
  }
  // Expiry (Phase 6 security review F9): an invitation that expired
  // while awaiting Super Admin approval can no longer be decided —
  // flip it to EXPIRED (conditional on it still being
  // PENDING_APPROVAL, so a racing decision is never overwritten) and
  // refuse, audited like this loader's other denials. Applies to both
  // approve and reject, which share this loader.
  if (invitation.expiresAt.getTime() <= Date.now()) {
    await prisma.userInvitation.updateMany({
      where: { id: invitation.id, status: "PENDING_APPROVAL" },
      data: { status: "EXPIRED" },
    });
    await auditInvitationActionDenied(actor, invitation, "invitation_expired");
    throw new DomainValidationError(
      "Invitation has expired — it can no longer be approved or rejected",
    );
  }
  return invitation;
}

/**
 * Approve an Admin-created invitation (Super Admin only): PENDING_APPROVAL →
 * PENDING via a conditional update, so two approvers racing the same
 * row cannot both succeed. The token becomes redeemable only now.
 */
export interface ApprovedInvitation extends InvitationView {
  /** True when the accept link was emailed to the invitee. */
  emailSent: boolean;
  /** Fresh raw token (rotated on approval) for manual sharing when
   *  email failed. The pre-approval token is dead. */
  token: string;
}

export async function approveInvitation(
  actor: ActorContext,
  invitationId: string,
): Promise<ApprovedInvitation> {
  const invitation = await loadApprovableInvitation(actor, invitationId);
  const now = new Date();
  // Rotate the token on approval: the link minted at creation was
  // never emailed and may have been shown to the inviter, so the
  // redeemable credential is freshly issued here with a full TTL.
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);
  const claimed = await prisma.userInvitation.updateMany({
    where: { id: invitation.id, status: "PENDING_APPROVAL" },
    data: {
      status: "PENDING",
      approvedById: actor.userId,
      approvedAt: now,
      tokenHash: hashInvitationToken(token),
      expiresAt,
    },
  });
  if (claimed.count !== 1) {
    throw new DomainValidationError("Invitation was already decided");
  }
  await prisma.auditLog.create({
    data: {
      actorId: actor.userId,
      actorRole: actor.primaryRole,
      action: "user.invitation_approved",
      entityType: "UserInvitation",
      entityId: invitation.id,
      warehouseId: invitation.warehouseId,
      before: { status: "PENDING_APPROVAL" },
      after: {
        status: "PENDING",
        email: invitation.email,
        roleCode: invitation.role.code,
        invitedById: invitation.invitedById,
      },
    },
  });
  const emailSent = await sendInvitationEmail({
    email: invitation.email,
    roleCode: invitation.role.code,
    rawToken: token,
    expiresAt,
    invitedByName: invitation.invitedBy.fullName,
  });
  await auditInvitationDelivery(
    actor,
    { id: invitation.id, warehouseId: invitation.warehouseId, email: invitation.email },
    emailSent ? "email_sent" : "email_failed",
  );
  await notifyInviterOfDecision(actor, invitation, "approved");
  const updated = await prisma.userInvitation.findUniqueOrThrow({
    where: { id: invitation.id },
    include: invitationInclude,
  });
  return { ...toInvitationView(updated), emailSent, token };
}

/**
 * Reject an Admin-created invitation (Super Admin only): PENDING_APPROVAL →
 * REJECTED (terminal). A rejected token can never be redeemed —
 * acceptance claims only PENDING rows.
 */
export async function rejectInvitation(
  actor: ActorContext,
  invitationId: string,
  reason?: string,
): Promise<InvitationView> {
  const invitation = await loadApprovableInvitation(actor, invitationId);
  const now = new Date();
  const trimmedReason = reason?.trim() ? reason.trim().slice(0, 500) : null;
  const claimed = await prisma.userInvitation.updateMany({
    where: { id: invitation.id, status: "PENDING_APPROVAL" },
    data: {
      status: "REJECTED",
      rejectedById: actor.userId,
      rejectedAt: now,
      rejectionReason: trimmedReason,
    },
  });
  if (claimed.count !== 1) {
    throw new DomainValidationError("Invitation was already decided");
  }
  await prisma.auditLog.create({
    data: {
      actorId: actor.userId,
      actorRole: actor.primaryRole,
      action: "user.invitation_rejected",
      entityType: "UserInvitation",
      entityId: invitation.id,
      warehouseId: invitation.warehouseId,
      before: { status: "PENDING_APPROVAL" },
      after: {
        status: "REJECTED",
        email: invitation.email,
        roleCode: invitation.role.code,
        invitedById: invitation.invitedById,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      },
    },
  });
  await notifyInviterOfDecision(actor, invitation, "rejected", trimmedReason);
  const updated = await prisma.userInvitation.findUniqueOrThrow({
    where: { id: invitation.id },
    include: invitationInclude,
  });
  return toInvitationView(updated);
}

/**
 * Revoke a live invitation (PENDING or PENDING_APPROVAL → REVOKED).
 * Company-wide inviters may revoke any invitation; scoped inviters
 * only invitations into their own warehouses. Revocation is terminal —
 * acceptance claims only PENDING rows, and a revoked PENDING_APPROVAL
 * row can no longer be approved either.
 */
export async function revokeInvitation(
  actor: ActorContext,
  invitationId: string,
): Promise<InvitationView> {
  await requireInvitePermission(actor);
  const invitation = await prisma.userInvitation.findUnique({
    where: { id: invitationId },
    include: invitationInclude,
  });
  if (!invitation) throw new NotFoundError(`Invitation not found: ${invitationId}`);
  if (
    !isCompanyWideInviter(actor) &&
    !(invitation.warehouseId && actor.warehouseIds.includes(invitation.warehouseId))
  ) {
    await auditInvitationActionDenied(actor, invitation, "revoke_out_of_scope");
    throw new AuthorizationError("Invitation is outside your assigned scope");
  }
  if (invitation.status !== "PENDING" && invitation.status !== "PENDING_APPROVAL") {
    throw new DomainValidationError(
      `Invitation is ${invitation.status} — only a pending invitation can be revoked`,
    );
  }
  const claimed = await prisma.userInvitation.updateMany({
    where: { id: invitation.id, status: invitation.status },
    data: { status: "REVOKED" },
  });
  if (claimed.count !== 1) {
    throw new DomainValidationError("Invitation changed while it was being revoked");
  }
  await prisma.auditLog.create({
    data: {
      actorId: actor.userId,
      actorRole: actor.primaryRole,
      action: "user.invitation_revoked",
      entityType: "UserInvitation",
      entityId: invitation.id,
      warehouseId: invitation.warehouseId,
      before: { status: invitation.status },
      after: { status: "REVOKED", email: invitation.email, roleCode: invitation.role.code },
    },
  });
  const updated = await prisma.userInvitation.findUniqueOrThrow({
    where: { id: invitation.id },
    include: invitationInclude,
  });
  return toInvitationView(updated);
}

export interface ResentInvitation {
  invitationId: string;
  email: string;
  status: string;
  /** True when a fresh accept link was emailed (PENDING only). */
  emailSent: boolean;
  /** Fresh raw token for manual sharing; null for PENDING_APPROVAL
   *  reminders (no link is issued before approval). */
  token: string | null;
  expiresAt: string;
  /** True when approvers were reminded instead of emailing invitee. */
  remindedApprovers: boolean;
}

/**
 * Resend a pending invitation. PENDING: rotate the token (the old
 * link dies), extend expiry by a full TTL, email the fresh link.
 * PENDING_APPROVAL: no link exists to resend — remind eligible
 * approvers in-app instead. Permission/scope mirror revoke.
 */
export async function resendInvitation(
  actor: ActorContext,
  invitationId: string,
): Promise<ResentInvitation> {
  await requireInvitePermission(actor);
  const invitation = await prisma.userInvitation.findUnique({
    where: { id: invitationId },
    include: invitationInclude,
  });
  if (!invitation) throw new NotFoundError(`Invitation not found: ${invitationId}`);
  const ownVendorOwner =
    invitation.vendorId !== null &&
    actor.vendorId === invitation.vendorId &&
    actor.vendorRole === "OWNER";
  if (
    !isCompanyWideInviter(actor) &&
    !ownVendorOwner &&
    !(invitation.warehouseId && actor.warehouseIds.includes(invitation.warehouseId))
  ) {
    await auditInvitationActionDenied(actor, invitation, "resend_out_of_scope");
    throw new AuthorizationError("Invitation is outside your assigned scope");
  }
  if (invitation.status === "PENDING_APPROVAL") {
    const reminded = await notifyApprovers(
      actor,
      {
        id: invitation.id,
        email: invitation.email,
        roleCode: invitation.role.code,
        invitedById: invitation.invitedById,
      },
      true,
    );
    await auditInvitationDelivery(
      actor,
      { id: invitation.id, warehouseId: invitation.warehouseId, email: invitation.email },
      "approvers_reminded",
      { ...reminded },
    );
    return {
      invitationId: invitation.id,
      email: invitation.email,
      status: invitation.status,
      emailSent: false,
      token: null,
      expiresAt: invitation.expiresAt.toISOString(),
      remindedApprovers: true,
    };
  }
  if (invitation.status !== "PENDING") {
    throw new DomainValidationError(
      `Invitation is ${invitation.status} — only a pending invitation can be resent`,
    );
  }
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);
  const claimed = await prisma.userInvitation.updateMany({
    where: { id: invitation.id, status: "PENDING" },
    data: { tokenHash: hashInvitationToken(token), expiresAt },
  });
  if (claimed.count !== 1) {
    throw new DomainValidationError("Invitation changed while it was being resent");
  }
  await prisma.auditLog.create({
    data: {
      actorId: actor.userId,
      actorRole: actor.primaryRole,
      action: "user.invitation_resent",
      entityType: "UserInvitation",
      entityId: invitation.id,
      warehouseId: invitation.warehouseId,
      after: { email: invitation.email, roleCode: invitation.role.code, expiresAt: expiresAt.toISOString() },
    },
  });
  const emailSent = await sendInvitationEmail({
    email: invitation.email,
    roleCode: invitation.role.code,
    rawToken: token,
    expiresAt,
    invitedByName: invitation.invitedBy.fullName,
  });
  await auditInvitationDelivery(
    actor,
    { id: invitation.id, warehouseId: invitation.warehouseId, email: invitation.email },
    emailSent ? "email_sent" : "email_failed",
  );
  return {
    invitationId: invitation.id,
    email: invitation.email,
    status: "PENDING",
    emailSent,
    token,
    expiresAt: expiresAt.toISOString(),
    remindedApprovers: false,
  };
}
