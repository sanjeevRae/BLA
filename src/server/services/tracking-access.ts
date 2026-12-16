import "server-only";

import { prisma } from "@/lib/db/prisma";
import {
  TRACKING_IP_FAILURE_LIMIT,
  TRACKING_IP_FAILURE_WINDOW_MS,
} from "@/lib/deliveries/domain";

/**
 * Shared bookkeeping for the public tracking surfaces (Phase 10,
 * P3-2 / P6-R6 remainder; docs/security-architecture.md §7).
 *
 * The per-tracking-id lockout (TRACKING_DETAIL_MAX_FAILURES) stops
 * guessing against ONE parcel. This module is the per-IP dimension:
 * failed attempts from one client IP across ALL tracking ids share
 * one budget (TRACKING_IP_FAILURE_LIMIT per window). Every public
 * entry point — basic tracking, detailed tracking, complaint
 * creation — reserves against the budget in its service, so no
 * route can bypass it, and every denial stays the surface's own
 * indistinguishable NotFoundError: the limiter never answers with a
 * distinguishable 429.
 *
 * The IP comes from the trusted forwarding header (see
 * src/lib/auth/client-ip.ts for the trust assumption). When no IP
 * is available (internal calls, tests) the per-IP limiter is inert
 * — exactly like the login per-IP throttle.
 *
 * Parallel-batch cap (integration wiring, 2026-12-16): the budget
 * is RESERVED atomically BEFORE the package lookup, mirroring the
 * login IP throttle (authentication.ts). Previously the budget was
 * a read-check (`isTrackingIpBudgetExceeded`) and the failure row
 * was written after the lookup, so a parallel batch of N attempts
 * all passed the check before any failure was recorded — N guesses
 * inside one lookup window, regardless of the limit. Now a
 * reservation row (succeeded=false) is inserted under a per-IP
 * advisory lock after counting the window (reservations count), so
 * at most TRACKING_IP_FAILURE_LIMIT attempts per window ever reach
 * the lookup. The caller settles the reservation with the real
 * outcome:
 *  - failure (unknown code / phone mismatch): KEEP the row — it is
 *    exactly the failure row the old code wrote after the fact;
 *  - success / verified-but-capped denial: RELEASE it
 *    (releaseTrackingIpReservation deletes it), preserving the old
 *    net row counts (basic success stays write-free net-net;
 *    detailed success still clears prior failures and records one
 *    success row, which also removes the reservation).
 * A crash/error mid-attempt leaves the reservation counted as a
 * failure — fail-closed, and it decays with the window.
 *
 * Detailed/complaint callers also pass `codeLock`: the per-code
 * failure count is then checked inside the same transaction under
 * a per-tracking-id advisory lock (lock order is always IP, then
 * code), so a parallel batch against one code cannot slip past
 * TRACKING_DETAIL_MAX_FAILURES either. A code-locked denial writes
 * NO row (P6-R6: the lock must not refresh itself), and an
 * IP-exhausted denial writes no row (the budget decays).
 */

export interface TrackingRequestMeta {
  ipAddress?: string | null;
}

/** True when the IP has exhausted its failed-attempt budget.
 *  Read-only probe kept for diagnostics/tests; the public entry
 *  points reserve via reserveTrackingAttempt instead — a bare
 *  check-then-act here is exactly the parallel race above. */
export async function isTrackingIpBudgetExceeded(
  ipAddress: string | null | undefined,
): Promise<boolean> {
  if (!ipAddress) return false;
  const failures = await prisma.trackingAccessAttempt.count({
    where: {
      ipAddress,
      succeeded: false,
      createdAt: { gt: new Date(Date.now() - TRACKING_IP_FAILURE_WINDOW_MS) },
    },
  });
  return failures >= TRACKING_IP_FAILURE_LIMIT;
}

export type TrackingReservation =
  | { status: "reserved"; reservationId: string | null }
  | { status: "ip_exceeded" }
  | { status: "code_locked" };

/**
 * Atomically reserve one public-tracking attempt against the
 * per-IP budget (and, when `codeLock` is given, the per-code
 * lockout). `reservationId` is null only when no IP is available
 * AND no code lock applies (basic tracking without an IP): the
 * limiter is inert and the caller records a failure itself, as
 * before. In every other reserved case the reservation row IS the
 * attempt row — keep it on failure, release it on success.
 */
export async function reserveTrackingAttempt(input: {
  ipAddress: string | null | undefined;
  trackingId: string;
  phoneHash: string;
  codeLock?: { maxFailures: number; windowMs: number };
}): Promise<TrackingReservation> {
  const ipAddress = input.ipAddress ?? null;
  if (!ipAddress && !input.codeLock) {
    return { status: "reserved", reservationId: null };
  }
  return prisma.$transaction(
    async (tx) => {
      if (ipAddress) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`tracking-ip:${ipAddress}`})::bigint)`;
        const failures = await tx.trackingAccessAttempt.count({
          where: {
            ipAddress,
            succeeded: false,
            createdAt: {
              gt: new Date(Date.now() - TRACKING_IP_FAILURE_WINDOW_MS),
            },
          },
        });
        if (failures >= TRACKING_IP_FAILURE_LIMIT) {
          return { status: "ip_exceeded" } as const;
        }
      }
      if (input.codeLock) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`tracking-code:${input.trackingId}`})::bigint)`;
        const failures = await tx.trackingAccessAttempt.count({
          where: {
            trackingId: input.trackingId,
            succeeded: false,
            createdAt: { gt: new Date(Date.now() - input.codeLock.windowMs) },
          },
        });
        if (failures >= input.codeLock.maxFailures) {
          return { status: "code_locked" } as const;
        }
      }
      const reservation = await tx.trackingAccessAttempt.create({
        data: {
          trackingId: input.trackingId,
          phoneHash: input.phoneHash,
          succeeded: false,
          ipAddress,
        },
        select: { id: true },
      });
      return { status: "reserved", reservationId: reservation.id } as const;
    },
    {
      // Reservations queue on the advisory locks under a parallel
      // batch; Prisma's 5s interactive-transaction default would
      // error the queued attempts instead of throttling them
      // (same bound as the login reservation).
      maxWait: 60_000,
      timeout: 60_000,
    },
  );
}

/**
 * Release a reservation whose attempt did NOT fail (success, or a
 * verified caller refused by a later cap): delete the row so it
 * never counts against the budget or the code lockout. Idempotent
 * — detailed success already deletes it via its clear-prior-
 * failures sweep, and a null id (inert limiter) is a no-op.
 */
export async function releaseTrackingIpReservation(
  reservationId: string | null,
): Promise<void> {
  if (!reservationId) return;
  await prisma.trackingAccessAttempt.deleteMany({
    where: { id: reservationId },
  });
}
