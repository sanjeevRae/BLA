import "server-only";

import { prisma } from "@/lib/db/prisma";
import {
  landingPathForRoles,
  primaryRoleFor,
  type RoleCode,
} from "@/lib/permissions/catalog";
import type { ActorContext } from "@/lib/auth/actor";
import { SESSION_MAX_AGE_SECONDS } from "@/lib/auth/session-cookie";
import { evaluateSessionActivity } from "@/lib/auth/session-policy";
import { fetchActorRowBySessionToken } from "@/lib/auth/actor-query";
import {
  idleTimeoutMsFromValues,
  isMfaPrivilegedRoleSet,
  mfaRequiredFromValue,
} from "@/server/services/system-settings";

/**
 * Fast-path actor resolution from a raw session token (speed round
 * 5). Factored out of permissions.ts — free of the Auth.js import
 * chain — so integration suites can drive it against real Session
 * rows. Production callers go through getActorContext (cookie +
 * React cache) in permissions.ts.
 */
/** Fast-path actor resolution from a raw session token. Exported for
 *  the equivalence integration suite; production callers go through
 *  getActorContext (cookie + React cache). */
export async function resolveActorBySessionToken(
  sessionToken: string,
  activity: "interactive" | "passive" = "interactive",
): Promise<ActorContext | null> {

  const started = Date.now();
  const row = await fetchActorRowBySessionToken(sessionToken);
  const durationMs = Date.now() - started;
  if (durationMs > 500) {
    console.warn(`[slow-actor] ${durationMs}ms`);
  }
  if (!row) return null;

  const now = new Date();
  if (row.sessionRevokedAt || row.sessionExpires.getTime() <= now.getTime()) {
    await prisma.session.deleteMany({ where: { id: row.sessionId } });
    return null;
  }
  if (row.status !== "ACTIVE") return null;

  const roles: RoleCode[] = [];
  for (const role of row.roles) {
    if (role.isActive) roles.push(role.code as RoleCode);
  }

  const idleLimitMs = idleTimeoutMsFromValues(
    roles,
    row.idleStaffRaw,
    row.idlePrivilegedRaw,
  );
  const decision = evaluateSessionActivity(row.lastActivityAt, idleLimitMs, now);
  if (decision.expired) {
    await prisma.session.deleteMany({ where: { id: row.sessionId } });
    return null;
  }
  // Auth.js updateAge parity: extend the absolute expiry once the
  // session is more than 24h into its 7-day life.
  const shouldExtend =
    row.sessionExpires.getTime() - now.getTime() <
    (SESSION_MAX_AGE_SECONDS - 24 * 60 * 60) * 1000;
  // A background badge check must never extend an unattended session.
  if (activity === "interactive" && (decision.shouldTouch || shouldExtend)) {
    await prisma.session.updateMany({
      where: { id: row.sessionId },
      data: {
        ...(decision.shouldTouch ? { lastActivityAt: now } : {}),
        ...(shouldExtend
          ? { expires: new Date(now.getTime() + SESSION_MAX_AGE_SECONDS * 1000) }
          : {}),
      },
    });
  }

  const mfaPending =
    isMfaPrivilegedRoleSet(roles) && row.mfaEnabled && row.mfaVerifiedAt === null;
  const mfaEnrolmentRequired =
    isMfaPrivilegedRoleSet(roles) &&
    !row.mfaEnabled &&
    mfaRequiredFromValue(row.mfaRequiredRaw);

  return {
    userId: row.userId,
    email: row.email,
    fullName: row.fullName,
    status: row.status,
    mustChangePassword: row.mustChangePassword,
    mfaEnrolled: row.mfaEnabled,
    mfaEnrolmentRequired,
    mfaPending,
    roles,
    primaryRole: primaryRoleFor(roles),
    permissions: new Set(row.permissionCodes),
    warehouseIds: row.memberships.map((m) => m.warehouseId),
    membershipRoles: row.memberships.map((m) => ({
      warehouseId: m.warehouseId,
      roleCode: m.roleCode as RoleCode,
    })),
    vendorId: roles.includes("VENDOR") ? row.vendorId : null,
    vendorRole: roles.includes("VENDOR") ? row.vendorRole : null,
    driverId:
      roles.includes("RIDER") || roles.includes("LINEHAUL_DRIVER")
        ? row.driverId
        : null,
    customerId: roles.includes("CUSTOMER") ? row.customerId : null,
    landingPath: landingPathForRoles(roles),
  };
}

