import "server-only";

import { compare } from "bcryptjs";

import { prisma } from "@/lib/db/prisma";
import {
  evaluateLoginEligibility,
  IP_FAILURE_LIMIT,
  IP_FAILURE_WINDOW_MS,
  LOCK_DURATION_MS,
  MAX_FAILED_ATTEMPTS,
} from "@/lib/auth/login-guard";
import { landingPathForRoles } from "@/lib/permissions/catalog";
import {
  isMfaPrivilegedRoleSet,
  isMfaRequiredForPrivileged,
} from "@/server/services/system-settings";

/**
 * Credential verification (docs/security-architecture.md §2).
 *
 * Verifies email + bcrypt password hash and owns every side effect of a
 * login attempt: LoginAttempt recording, per-IP throttling, the failure
 * counter and lockout, and the audit entries. Returns the user on success
 * and null on ANY failure — callers must not learn which check failed.
 *
 * This service is called by the login Server Action (see
 * src/app/(public)/login/actions.ts). Auth.js owns session resolution
 * over the database sessions this flow creates; the installed Auth.js
 * version cannot pair its Credentials provider with database sessions,
 * so the sign-in endpoint is ours while the session store, cookie
 * contract and expiry remain Auth.js's.
 */

/** Dummy bcrypt hash so unknown-email logins cost the same compare as real
 *  ones. Cost 12 to match the password hashing cost (Phase 2 review
 *  P2-12) — a cheaper dummy would re-open the F7 timing channel. */
const DUMMY_HASH = "$2b$12$ZjhVh53BWy1oisBtzToUx.Ckzfy98BhdhQCOKonBg2cr0jaSCFrny";

export interface LoginRequestMeta {
  ipAddress: string | null;
  userAgent: string | null;
}

export interface AuthenticatedUser {
  id: string;
  email: string;
  fullName: string;
  /** When true the login flow must route the user to the set-password
   *  step before any dashboard access (security doc §2/§4). */
  mustChangePassword: boolean;
  /** Phase 10 (F13): privileged account that must complete TOTP
   *  enrolment before any dashboard access (policy in SystemSetting). */
  mfaEnrolmentRequired: boolean;
  /** Phase 10 (F13): privileged account with MFA enrolled — the new
   *  session is MFA-pending until the TOTP challenge stamps it. */
  mfaChallengeRequired: boolean;
  /** Role landing path from the same role set getActorContext uses,
   *  so the login action can redirect straight there (speed round
   *  2: removes the /go hop). /go remains the fallback. */
  landingPath: string;
}

export async function verifyCredentials(
  emailRaw: string,
  password: string,
  meta: LoginRequestMeta,
): Promise<AuthenticatedUser | null> {
  const email = emailRaw.trim().toLowerCase();
  const { ipAddress, userAgent } = meta;

  // Parallel-batch cap (lock-gaps audit, team D): both throttles
  // RESERVE their slot atomically BEFORE the bcrypt compare.
  // Previously the IP count and the lockout eligibility were read
  // checks, so a parallel batch of N attempts all passed both
  // before any failure was recorded — N guesses inside one compare
  // window, regardless of the limits. Now:
  //  - per-IP: an in_progress LoginAttempt reservation row is
  //    inserted under a per-IP advisory lock after counting the
  //    window (reservations count), so at most IP_FAILURE_LIMIT
  //    attempts per window ever reach the compare; the reservation
  //    is finalised in place with the real outcome.
  //  - per-account: failedLoginAttempts is atomically incremented
  //    as a claim (only while below MAX_FAILED_ATTEMPTS and not
  //    locked), so at most MAX_FAILED_ATTEMPTS attempts per lockout
  //    cycle reach the compare. A success resets the counter
  //    (absorbing its own claim); a crash mid-attempt leaves the
  //    claim counted — fail-closed, bounded by the lockout.
  let reservationId: string | null = null;
  const recordAttempt = async (
    userId: string | null,
    success: boolean,
    reason: string | null,
  ): Promise<void> => {
    if (reservationId) {
      await prisma.loginAttempt.update({
        where: { id: reservationId },
        data: { userId, success, reason },
      });
    } else {
      await prisma.loginAttempt.create({
        data: { email, userId, success, reason, ipAddress, userAgent },
      });
    }
  };

  // Per-IP throttle reservation. Rows recorded AS ip_throttled are
  // excluded from the count: they are a consequence of throttling,
  // and counting them would let continued attempts keep refreshing
  // the window so the block never lapses (self-extension).
  if (ipAddress) {
    reservationId = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${ipAddress})::bigint)`;
      const recentIpFailures = await tx.loginAttempt.count({
        where: {
          ipAddress,
          success: false,
          reason: { not: "ip_throttled" },
          createdAt: { gte: new Date(Date.now() - IP_FAILURE_WINDOW_MS) },
        },
      });
      if (recentIpFailures >= IP_FAILURE_LIMIT) return null;
      const reservation = await tx.loginAttempt.create({
        data: { email, userId: null, success: false, reason: "in_progress", ipAddress, userAgent },
        select: { id: true },
      });
      return reservation.id;
    }, {
      // Reservations queue on the advisory lock under a parallel
      // batch; Prisma's 5s interactive-transaction default would
      // error the queued attempts instead of throttling them.
      maxWait: 60_000,
      timeout: 60_000,
    });
    if (!reservationId) {
      await compare(password, DUMMY_HASH); // keep the timing uniform
      await prisma.loginAttempt.create({
        data: { email, userId: null, success: false, reason: "ip_throttled", ipAddress, userAgent },
      });
      return null;
    }
  }

  const user = await prisma.user.findUnique({
    where: { email },
    include: { roles: { include: { role: true } } },
  });
  if (!user) {
    await compare(password, DUMMY_HASH); // blunt timing enumeration
    await recordAttempt(null, false, "unknown_user");
    return null;
  }

  // Every early return below still pays a dummy bcrypt compare, so a
  // suspended/locked/password-less account is indistinguishable by timing
  // from a wrong password (the error message is already uniform).
  const eligibility = evaluateLoginEligibility(user);
  if (!eligibility.ok) {
    await compare(password, DUMMY_HASH);
    await recordAttempt(user.id, false, eligibility.reason);
    return null;
  }

  if (!user.passwordHash) {
    await compare(password, DUMMY_HASH);
    await recordAttempt(user.id, false, "no_password_set");
    return null;
  }

  // Atomic account claim: one UPDATE that increments the counter
  // only while a slot remains. Parallel attempts serialise on the
  // row; exactly MAX_FAILED_ATTEMPTS of them (minus prior failures)
  // get a slot, the rest are refused before comparing.
  const claimSlot = async (): Promise<number | null> => {
    const rows = await prisma.$queryRaw<{ failedLoginAttempts: number }[]>`
      UPDATE "app"."User"
      SET "failedLoginAttempts" = "failedLoginAttempts" + 1
      WHERE "id" = ${user.id}
        AND "failedLoginAttempts" < ${MAX_FAILED_ATTEMPTS}
        AND ("lockedUntil" IS NULL OR "lockedUntil" <= now())
      RETURNING "failedLoginAttempts"`;
    return rows[0]?.failedLoginAttempts ?? null;
  };
  let claimedAttempts = await claimSlot();
  if (claimedAttempts === null) {
    // Legacy/inconsistent state: counter OVER the threshold (the
    // pre-claim code could overshoot under parallel failures) but
    // no active lock. Reset it (conditionally, so a live lock is
    // never cleared) and retry the claim once. Exactly AT the
    // threshold is NOT reset: that is indistinguishable from a
    // batch whose last claim is still comparing, and resetting it
    // would hand the next parallel attempt an eleventh guess.
    const reset = await prisma.user.updateMany({
      where: {
        id: user.id,
        failedLoginAttempts: { gt: MAX_FAILED_ATTEMPTS },
        OR: [{ lockedUntil: null }, { lockedUntil: { lte: new Date() } }],
      },
      data: { failedLoginAttempts: 0, lockedUntil: null },
    });
    if (reset.count === 1) claimedAttempts = await claimSlot();
  }
  if (claimedAttempts === null) {
    await compare(password, DUMMY_HASH);
    await recordAttempt(user.id, false, "locked");
    return null;
  }

  const passwordOk = await compare(password, user.passwordHash);
  if (!passwordOk) {
    let lockedNow = false;
    if (claimedAttempts >= MAX_FAILED_ATTEMPTS) {
      // This claim took the last slot: engage the lock and reset
      // the counter for the next cycle. Conditional on the counter
      // still being at the threshold so exactly one attempt writes
      // the lock (and its audit).
      const engaged = await prisma.user.updateMany({
        where: { id: user.id, failedLoginAttempts: { gte: MAX_FAILED_ATTEMPTS } },
        data: {
          failedLoginAttempts: 0,
          lockedUntil: new Date(Date.now() + LOCK_DURATION_MS),
        },
      });
      lockedNow = engaged.count === 1;
    } else if (user.lockedUntil !== null) {
      // Below the threshold: clear a stale, already-expired lock
      // stamp — conditionally, so a lock engaged by a parallel
      // attempt in the meantime is never cleared here.
      await prisma.user.updateMany({
        where: { id: user.id, lockedUntil: { lte: new Date() } },
        data: { lockedUntil: null },
      });
    }
    await recordAttempt(user.id, false, "bad_password");
    if (lockedNow) {
      await prisma.auditLog.create({
        data: {
          actorId: user.id,
          action: "login.locked",
          entityType: "User",
          entityId: user.id,
          ipAddress,
          userAgent,
        },
      });
    }
    return null;
  }

  // Success resets counter + lock (absorbing this attempt's claim)
  // — but only if no lock engaged while the compare ran: parallel
  // failures reaching the threshold mid-compare must not have
  // their lock silently cleared by this success.
  const finalised = await prisma.user.updateMany({
    where: {
      id: user.id,
      OR: [{ lockedUntil: null }, { lockedUntil: { lte: new Date() } }],
    },
    data: { failedLoginAttempts: 0, lockedUntil: null, lastLoginAt: new Date() },
  });
  if (finalised.count !== 1) {
    await recordAttempt(user.id, false, "locked");
    return null;
  }
  await recordAttempt(user.id, true, null);
  await prisma.auditLog.create({
    data: {
      actorId: user.id,
      action: "auth.login",
      entityType: "User",
      entityId: user.id,
      ipAddress,
      userAgent,
    },
  });

  // Phase 10 (F13): the login action routes on these flags — the
  // session it creates is restricted (ActorContext flags, computed
  // from the same state in getActorContext) until enrolment or the
  // challenge completes.
  const roleCodes = user.roles.filter((r) => r.role.isActive).map((r) => r.role.code);
  const mfaPrivileged = isMfaPrivilegedRoleSet(roleCodes);
  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    mustChangePassword: user.mustChangePassword,
    mfaEnrolmentRequired:
      mfaPrivileged && !user.mfaEnabled && (await isMfaRequiredForPrivileged()),
    mfaChallengeRequired: mfaPrivileged && user.mfaEnabled,
    landingPath: landingPathForRoles(roleCodes),
  };
}
