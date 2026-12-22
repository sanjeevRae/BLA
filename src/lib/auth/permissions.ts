import "server-only";

import { cache } from "react";

import { cookies } from "next/headers";

import { auth } from "@/auth";
import { prisma } from "@/lib/db/prisma";
import {
  landingPathForRoles,
  primaryRoleFor,
  type RoleCode,
} from "@/lib/permissions/catalog";
import {
  AuthenticationError,
  requireAccessGranted,
  type ActorContext,
} from "@/lib/auth/actor";
import { cached } from "@/lib/cache";
import {
  sessionCookieName,
  sessionCookieNames,
} from "@/lib/auth/session-cookie";
import { applySessionPolicy } from "@/lib/auth/session-enforcement";
import { resolveActorBySessionToken } from "@/lib/auth/actor-resolution";
import {
  isMfaPrivilegedRoleSet,
  isMfaRequiredForPrivileged,
} from "@/server/services/system-settings";

export {
  AuthenticationError,
  AuthorizationError,
  hasPermission,
  requireAccessGranted,
  requireMfaSatisfied,
  requirePermission,
  requireUnflagged,
  type ActorContext,
} from "@/lib/auth/actor";

/**
 * Central authorization (docs/security-architecture.md §3).
 *
 * Every request builds an ActorContext once, server-side, from the session
 * plus the CURRENT database state — roles, permissions and warehouse
 * memberships are never taken from client input or cached claims. Handlers
 * call requirePermission() as their first statement; repositories apply
 * the actor's scope inside their queries.
 */

/**
 * Build the ActorContext for the current request, or null when there is no
 * valid session. A user whose account is no longer ACTIVE (suspended or
 * deactivated after login) resolves to null — their existing cookie stops
 * working immediately (docs/security-architecture.md §2, Scenario 17).
 */
async function buildActorContextLegacy(): Promise<ActorContext | null> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return null;

  // Fresh every request: account status, mustChangePassword and MFA
  // flags, the user's own role assignments and warehouse
  // memberships. Only the role->permission catalogue mapping and
  // the vendor/customer/driver scope links are cached (below).
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      roles: {
        include: {
          role: { select: { id: true, code: true, isActive: true } },
        },
      },
      memberships: { where: { revokedAt: null }, include: { role: true } },
    },
  });

  if (!user || user.status !== "ACTIVE") return null;

  const roles: RoleCode[] = [];
  const activeRoleIds: string[] = [];
  for (const userRole of user.roles) {
    if (!userRole.role.isActive) continue;
    roles.push(userRole.role.code as RoleCode);
    activeRoleIds.push(userRole.role.id);
  }
  // Role grants cache (60s): the catalogue mapping role->permissions
  // changes only when an admin edits role grants (no such mutation
  // path exists yet; invalidateRoleGrantsCache covers it when one
  // lands). The user's role ASSIGNMENTS above stay fresh, so
  // removing a role from a user takes effect on their next request.
  const permissionCodes = await cached<string[]>(
    `role-grants:${[...activeRoleIds].sort().join(",")}`,
    60_000,
    async () => {
      if (activeRoleIds.length === 0) return [];
      const grants = await prisma.rolePermission.findMany({
        where: { roleId: { in: activeRoleIds } },
        select: { permission: { select: { code: true } } },
      });
      return [...new Set(grants.map((g) => g.permission.code))];
    },
    ["role-grants"],
  );
  const permissions = new Set<string>(permissionCodes);

  // Phase 10 session-row policy (hard gates F8 + F13), enforced on
  // the SAME database session Auth.js just resolved — the cookie in
  // this request names it (session-cookie.ts mirrors the Auth.js
  // cookie contract). See session-enforcement.ts.
  let mfaPending = false;
  let sessionToken: string | undefined;
  try {
    sessionToken = (await cookies()).get(sessionCookieName())?.value;
  } catch {
    // Outside a request scope there is no cookie to read (the
    // service-level suites drive getActorContext directly against a
    // stubbed Auth.js session). The resolved session then stands on
    // its own — there is no request session row to enforce against.
    // Inside a real request cookies() never throws.
    sessionToken = undefined;
  }
  // Perf: session policy, MFA-enrolment setting and scope links are
  // independent — run them concurrently instead of 3 sequential
  // round trips to a far-away database.
  const sessionPolicyPromise = sessionToken
    ? applySessionPolicy(sessionToken, user.id, roles, user.mfaEnabled)
    : Promise.resolve(null);
  const mfaSettingPromise =
    isMfaPrivilegedRoleSet(roles) && !user.mfaEnabled
      ? isMfaRequiredForPrivileged()
      : Promise.resolve(false);

  // Phase 3 scope links: the vendor organisation (via an active
  // VendorUser row on an active vendor) and the customer record linked
  // to this login. Resolved from the database on every request, never
  // from client input (security doc §3.3).
  // P3-4: the vendor link resolves only while the vendor is APPROVED —
  // a suspended / rejected / not-yet-approved vendor's users keep their
  // login and roles but lose all vendor portal data immediately.
  const wantsVendor = roles.includes("VENDOR");
  const wantsCustomer = roles.includes("CUSTOMER");
  const wantsDriver = roles.includes("RIDER") || roles.includes("LINEHAUL_DRIVER");
  const [sessionOutcome, mfaEnrolmentRequired, vendorLink, customerProfile, driverProfile] =
    await Promise.all([
    sessionPolicyPromise,
    mfaSettingPromise,
    // Scope-link cache (30s): vendor/customer/driver link ids.
    // Staleness bound: a vendor suspension or link change can lag
    // up to 30s in actor resolution; setUserRoles and membership
    // mutations invalidate via invalidateActorCaches. Session,
    // status, password/MFA flags above are never cached.
    wantsVendor ? cached(
      `actor-scope:vendor:${user.id}`,
      30_000,
      () => prisma.vendorUser.findFirst({
        where: {
          userId: user.id,
          isActive: true,
          vendor: { isActive: true, verificationStatus: "APPROVED" },
        },
        orderBy: { createdAt: "asc" },
      }),
      [`actor-scope:${user.id}`],
    ) : Promise.resolve(null),
    // Phase 10 slice 2 (P3-5): a customer record that was merged
    // into a winner keeps its userId link on the LOSER row, so a
    // plain findUnique would resolve the merged-away record and the
    // customer would lose portal access to the merged history.
    // Follow the merge chain to the surviving record (defensive
    // loop bound — merge chains are short and cycles are impossible
    // through the merge service, which only points losers at
    // unmerged winners).
    wantsCustomer ? cached(`actor-scope:customer:${user.id}`, 30_000, async () => {
      let profile = await prisma.customer.findUnique({ where: { userId: user.id } });
      for (let hop = 0; profile?.isMerged && profile.mergedIntoId && hop < 10; hop++) {
        profile = await prisma.customer.findUnique({ where: { id: profile.mergedIntoId } });
      }
      return profile?.isMerged ? null : profile;
    }, [`actor-scope:${user.id}`]) : Promise.resolve(null),
    // Phase 5: the operational Driver profile (1:1 with the user).
    // Resolved regardless of employment status — the services decide
    // what a suspended/inactive driver may still see (their history),
    // while assignment checks enforce employment + availability.
    wantsDriver ? cached(
      `actor-scope:driver:${user.id}`,
      30_000,
      () => prisma.driver.findUnique({
        where: { userId: user.id },
        select: { id: true },
      }),
      [`actor-scope:${user.id}`],
    ) : Promise.resolve(null),
  ]);
  if (sessionOutcome?.expired) return null;
  mfaPending = sessionOutcome?.mfaPending ?? false;

  return {
    userId: user.id,
    email: user.email,
    fullName: user.fullName,
    status: user.status,
    mustChangePassword: user.mustChangePassword,
    mfaEnrolled: user.mfaEnabled,
    mfaEnrolmentRequired,
    mfaPending,
    roles,
    primaryRole: primaryRoleFor(roles),
    permissions,
    warehouseIds: user.memberships.map((m) => m.warehouseId),
    membershipRoles: user.memberships.map((m) => ({
      warehouseId: m.warehouseId,
      roleCode: m.role.code as RoleCode,
    })),
    vendorId: vendorLink?.vendorId ?? null,
    vendorRole: vendorLink?.vendorRole ?? null,
    driverId: driverProfile?.id ?? null,
    customerId: customerProfile?.id ?? null,
    landingPath: landingPathForRoles(roles),
  };
}


/**
 * Fast path (speed round 5): ONE database round trip for session +
 * user + roles + memberships + scope links + permissions + hot
 * settings (actor-query.ts), replacing the Auth.js lookup + Prisma
 * includes + grants/policy/scope/settings chain. Security semantics
 * are identical and every field is read fresh:
 * - missing/expired/revoked session row -> null (expired rows are
 *   deleted, as the Auth.js adapter did);
 * - non-ACTIVE account -> null immediately;
 * - idle timeout (F8) deletes the session and resolves null;
 * - MFA-pending (F13) computed from mfaVerifiedAt exactly as
 *   applySessionPolicy did;
 * - session expiry extension mirrors Auth.js updateAge (24h):
 *   a session older than a day gets its 7-day expiry pushed out,
 *   in the same throttled write as the activity touch.
 * Returns undefined when there is no request cookie context, so the
 * caller can fall back to the legacy Auth.js path (service-level
 * suites); a readable cookie jar with no session cookie is a plain
 * signed-out request and resolves null without touching the DB.
 */
async function buildActorContextFast(activity: "interactive" | "passive" = "interactive"): Promise<ActorContext | null | undefined> {
  let sessionToken: string | undefined;
  try {
    const store = await cookies();
    for (const name of sessionCookieNames()) {
      sessionToken = store.get(name)?.value;
      if (sessionToken) break;
    }
  } catch {
    return undefined;
  }
  if (!sessionToken) return null;
  return resolveActorBySessionToken(sessionToken, activity);
}

/** Background reads still enforce expiry, suspension and revocation. */
export async function getPassiveActorContext() {
  return (await buildActorContextFast("passive")) ?? null;
}

async function buildActorContext(): Promise<ActorContext | null> {
  const fast = await buildActorContextFast();
  if (fast !== undefined) return fast;
  return buildActorContextLegacy();
}

/**
 * Request-memoized getActorContext (performance audit C2): layouts,
 * pages and nested server components in one request previously each
 * re-ran the full session + user/roles/memberships + scope-link
 * query set. React cache() dedupes to one build per request; it is
 * NOT a cross-request cache — every new request re-reads current
 * database state, so suspension/revocation immediacy is unchanged.
 * Outside a React request scope (service-level tests) cache() is a
 * no-op and every call rebuilds, exactly as before.
 */
export const getActorContext: () => Promise<ActorContext | null> =
  cache(buildActorContext);

/** Like getActorContext, but throws AuthenticationError when signed out. */
export async function requireActor(): Promise<ActorContext> {
  const actor = await getActorContext();
  if (!actor) throw new AuthenticationError();
  return actor;
}

/**
 * requireActor + the full access gate: the mustChangePassword check
 * (Phase 2 review P2-3) and the Phase 10 MFA check (gate F13).
 * Restricted accounts are refused everywhere except the exempt
 * resolution paths (password change, MFA enrolment/challenge,
 * sign-out), not just on dashboard pages.
 */
export async function requireUnflaggedActor(): Promise<ActorContext> {
  const actor = await requireActor();
  requireAccessGranted(actor);
  return actor;
}

