import "server-only";

import { Prisma, type DriverLocationPing, type TrackingSession } from "@prisma/client";
import { z } from "zod";

import { prisma } from "@/lib/db/prisma";
import {
  AuthorizationError,
  hasPermission,
  type ActorContext,
} from "@/lib/auth/actor";
import {
  ConflictError,
  DomainValidationError,
  NotFoundError,
  RateLimitError,
} from "@/lib/errors";
import {
  toTrackingClientConfig,
  type TrackingClientConfig,
  type TrackingConfig,
} from "@/lib/tracking/config";
import { getTrackingConfig } from "@/server/services/system-settings";
import {
  ACTIVE_BATCH_STATUSES_FOR_TRACKING,
  ACTIVE_TRIP_STATUSES_FOR_TRACKING,
  TERMINAL_BATCH_STATUSES,
  TERMINAL_TRIP_STATUSES,
  type TrackingEndReason,
} from "@/lib/tracking/domain";
import {
  auditAccessDenied,
  isUniqueViolation,
  parse,
  requirePermAudited,
} from "@/server/services/scoping";
import { auditOps, isUnscoped } from "@/server/services/warehouse-ops-shared";
import {
  accuracyState,
  computeCadenceFreshness,
  effectiveFutureToleranceSeconds,
  effectiveMaxAccuracyMeters,
  isLowAccuracy,
  isStationary,
  positionAgeSeconds,
  type AccuracyState,
} from "@/server/services/tracking-freshness";

/**
 * Driver-side GPS tracking WRITE path (Phase 3 V2): session
 * lifecycle (start / pause / resume / stop), the location-ping
 * ingest transaction, assignment-completion auto-end hooks, and the
 * maintenance sweeps (abandoned-session expiry, ping retention).
 * Live-operations READS live in a separate service.
 *
 * Concurrency: every session mutation takes the TrackingSession row
 * lock (SELECT … FOR UPDATE) inside its transaction, so a ping can
 * never slip in after a stop/pause/auto-end has committed, and vice
 * versa. The one-active-session-per-driver partial unique index is
 * the race backstop for concurrent starts.
 */

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Load the tracking config: delegates to system-settings'
 *  getTrackingConfig() (30s TTL cache, invalidated on operator
 *  writes) so ping ingest, live operations, drivers and
 *  maintenance all share one cached reader instead of each
 *  resolving the SystemSetting row uncached. */
export async function loadTrackingConfig(): Promise<TrackingConfig> {
  return getTrackingConfig();
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export interface TrackingSessionView {
  id: string;
  driverId: string;
  tripId: string | null;
  deliveryBatchId: string | null;
  trackingType: string;
  originWarehouseId: string;
  destinationWarehouseId: string | null;
  status: string;
  startedAt: string;
  endedAt: string | null;
  startReason: string;
  endReason: string | null;
  permissionAcknowledgedAt: string;
  createdAt: string;
  updatedAt: string;
}

export function toTrackingSessionView(row: TrackingSession): TrackingSessionView {
  return {
    id: row.id,
    driverId: row.driverId,
    tripId: row.tripId,
    deliveryBatchId: row.deliveryBatchId,
    trackingType: row.trackingType,
    originWarehouseId: row.originWarehouseId,
    destinationWarehouseId: row.destinationWarehouseId,
    status: row.status,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
    startReason: row.startReason,
    endReason: row.endReason,
    permissionAcknowledgedAt: row.permissionAcknowledgedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface LocationPingView {
  id: string;
  trackingSessionId: string;
  driverId: string;
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  speedMetersPerSecond: number | null;
  headingDegrees: number | null;
  recordedAt: string;
  receivedAt: string;
  sequenceId: number;
  source: string;
  createdAt: string;
}

export function toLocationPingView(row: DriverLocationPing): LocationPingView {
  return {
    id: row.id,
    trackingSessionId: row.trackingSessionId,
    driverId: row.driverId,
    latitude: row.latitude,
    longitude: row.longitude,
    accuracyMeters: row.accuracyMeters,
    speedMetersPerSecond: row.speedMetersPerSecond,
    headingDegrees: row.headingDegrees,
    recordedAt: row.recordedAt.toISOString(),
    receivedAt: row.receivedAt.toISOString(),
    sequenceId: row.sequenceId,
    source: row.source,
    createdAt: row.createdAt.toISOString(),
  };
}

export interface PostLocationPingResult {
  deduplicated: boolean;
  ping: LocationPingView;
  freshnessState: string;
  /** LOW when accuracy is worse than 1 km — a rough area, not a point. */
  accuracyState: AccuracyState;
  lowAccuracy: boolean;
  /** Age of the position itself (from recordedAt), in seconds. */
  positionAgeSeconds: number | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Tx = Prisma.TransactionClient;

/** Lock the TrackingSession row for the duration of the caller's
 *  transaction — the serialisation point shared by pings, stops,
 *  pauses and auto-ends. */
async function lockSessionRow(tx: Tx, sessionId: string): Promise<void> {
  await tx.$queryRaw(
    Prisma.sql`SELECT "id" FROM "app"."TrackingSession" WHERE "id" = ${sessionId} FOR UPDATE`,
  );
}

async function loadSessionOr404(sessionId: string): Promise<TrackingSession> {
  if (!sessionId) {
    throw new DomainValidationError("trackingSessionId is required");
  }
  const session = await prisma.trackingSession.findUnique({
    where: { id: sessionId },
  });
  if (!session) throw new NotFoundError("Tracking session not found");
  return session;
}

/** Mark the driver's current-location snapshot OFFLINE when it
 *  points at the given session (runs inside the caller's tx). */
async function markSnapshotOfflineInTx(
  tx: Tx,
  driverId: string,
  sessionId: string,
): Promise<void> {
  const snapshot = await tx.driverCurrentLocation.findUnique({
    where: { driverId },
    select: { trackingSessionId: true },
  });
  if (snapshot && snapshot.trackingSessionId === sessionId) {
    await tx.driverCurrentLocation.update({
      where: { driverId },
      data: { freshnessState: "OFFLINE" },
    });
  }
}

/** Clear the driver's current-location snapshot entirely when its
 *  session ENDS (stop / auto-end / expiry): coordinates are not
 *  retained past the end of tracking. The snapshot row is deleted
 *  (its coordinate columns are non-nullable), scoped to this
 *  driver + session so a newer session's snapshot is never touched.
 *  Pause deliberately does NOT clear — the session may resume. */
async function clearSnapshotOnEndInTx(
  tx: Tx,
  driverId: string,
  sessionId: string,
): Promise<void> {
  await tx.driverCurrentLocation.deleteMany({
    where: { driverId, trackingSessionId: sessionId },
  });
}

// ---------------------------------------------------------------------------
// Start session
// ---------------------------------------------------------------------------

export const startTrackingSessionSchema = z.object({
  tripId: z.string().min(1).optional(),
  deliveryBatchId: z.string().min(1).optional(),
  permissionAcknowledged: z.boolean(),
});
export type StartTrackingSessionInput = z.input<typeof startTrackingSessionSchema>;

export async function startTrackingSession(
  actor: ActorContext,
  input: unknown,
): Promise<TrackingSessionView> {
  const data = parse(startTrackingSessionSchema, input);
  await requirePermAudited(actor, "tracking.manage_own", "TrackingSession");
  if (!actor.driverId) {
    throw new AuthorizationError("Only drivers can start a tracking session");
  }
  const hasTrip = data.tripId != null;
  const hasBatch = data.deliveryBatchId != null;
  if (hasTrip === hasBatch) {
    throw new DomainValidationError(
      "Exactly one of tripId or deliveryBatchId must be provided",
    );
  }
  if (data.permissionAcknowledged !== true) {
    throw new DomainValidationError(
      "Tracking requires the driver's explicit acknowledgement",
    );
  }

  let trackingType: string;
  let originWarehouseId: string;
  let destinationWarehouseId: string | null;

  if (hasTrip) {
    const trip = await prisma.trip.findUnique({
      where: { id: data.tripId! },
      include: { transfer: true },
    });
    if (!trip) throw new NotFoundError("Trip not found");
    if (trip.driverId !== actor.driverId) {
      await auditAccessDenied(actor, "TrackingSession", {
        entityId: trip.id,
        reason: "tracking_trip_not_assigned_to_driver",
      });
      throw new AuthorizationError("This trip is not assigned to you");
    }
    if (
      !(ACTIVE_TRIP_STATUSES_FOR_TRACKING as readonly string[]).includes(trip.status)
    ) {
      throw new ConflictError(
        `Trip is ${trip.status} — GPS tracking can only run on an active trip`,
      );
    }
    trackingType = "LINEHAUL";
    originWarehouseId = trip.transfer.originWarehouseId;
    destinationWarehouseId = trip.transfer.destinationWarehouseId;
  } else {
    const batch = await prisma.deliveryBatch.findUnique({
      where: { id: data.deliveryBatchId! },
    });
    if (!batch) throw new NotFoundError("Delivery batch not found");
    if (batch.riderId !== actor.driverId) {
      await auditAccessDenied(actor, "TrackingSession", {
        entityId: batch.id,
        reason: "tracking_batch_not_assigned_to_driver",
      });
      throw new AuthorizationError("This batch is not assigned to you");
    }
    if (
      !(ACTIVE_BATCH_STATUSES_FOR_TRACKING as readonly string[]).includes(batch.status)
    ) {
      throw new ConflictError(
        `Batch is ${batch.status} — GPS tracking can only run on an open or in-progress batch`,
      );
    }
    trackingType = batch.kind === "PICKUP" ? "PICKUP" : "DELIVERY";
    originWarehouseId = batch.warehouseId;
    destinationWarehouseId = null;
  }

  const existing = await prisma.trackingSession.findFirst({
    where: { driverId: actor.driverId, status: { in: ["ACTIVE", "PAUSED"] } },
    select: { id: true },
  });
  if (existing) {
    throw new ConflictError("You already have an active tracking session");
  }

  const now = new Date();
  // Captured as a const so the create closure below keeps the
  // non-null narrowing from the driver check above.
  const driverId = actor.driverId;
  const createSession = () =>
    prisma.trackingSession.create({
      data: {
        driverId,
        tripId: data.tripId ?? null,
        deliveryBatchId: data.deliveryBatchId ?? null,
        trackingType,
        originWarehouseId,
        destinationWarehouseId,
        status: "ACTIVE",
        startReason: "DRIVER",
        permissionAcknowledgedAt: now,
      },
    });
  let created: TrackingSession;
  try {
    created = await createSession();
  } catch (error) {
    // P3R-2 (Phase 3 security review, closed in V3 Step 11): a
    // unique violation from this INSERT is the partial
    // one-active-session index firing — the create writes no other
    // unique value (the PK is a server-generated uuid). Prisma
    // reports this raw-SQL partial index's P2002 target as the
    // field list (["driverId"]), NOT the index name, so the old
    // name-matched check (isUniqueViolationOn) missed it and the
    // raw P2002 escaped whenever two starts passed the pre-check
    // above in lock-step — the test only passed when the loser's
    // pre-check happened to run after the winner's insert. Match
    // ANY P2002 here (the same lesson the resume path learned in
    // Phase 3 review F-1) and converge on the winner's session:
    // still live → the domain conflict; already ended → retry the
    // create once rather than reporting a phantom conflict.
    if (!isUniqueViolation(error)) throw error;
    const winner = await prisma.trackingSession.findFirst({
      where: { driverId, status: { in: ["ACTIVE", "PAUSED"] } },
      select: { id: true },
    });
    if (winner) {
      throw new ConflictError("You already have an active tracking session");
    }
    try {
      created = await createSession();
    } catch (retryError) {
      if (isUniqueViolation(retryError)) {
        throw new ConflictError("You already have an active tracking session");
      }
      throw retryError;
    }
  }

  await auditOps(actor, "tracking.session_started", "TrackingSession", created.id, {
    warehouseId: originWarehouseId,
    after: {
      trackingType,
      tripId: data.tripId ?? null,
      deliveryBatchId: data.deliveryBatchId ?? null,
    },
  });
  return toTrackingSessionView(created);
}

// ---------------------------------------------------------------------------
// Location ping ingest
// ---------------------------------------------------------------------------

export const postLocationPingSchema = z.object({
  trackingSessionId: z.string().min(1),
  latitude: z.number(),
  longitude: z.number(),
  accuracyMeters: z.number(),
  speedMetersPerSecond: z.number().nullable().optional(),
  headingDegrees: z.number().nullable().optional(),
  recordedAt: z.string().min(1),
  // The column is a Postgres int4: bound the value here so an
  // out-of-range sequence is a clean 400, not a raw DB error
  // (Phase 3 security review F-3).
  sequenceId: z.number().int().min(0).max(2147483647),
  // Accepted so legacy clients keep working, but NEVER trusted:
  // identity always comes from the authenticated actor. A value
  // that disagrees with the actor is audit-logged and ignored.
  driverId: z.string().optional(),
});
export type PostLocationPingInput = z.input<typeof postLocationPingSchema>;

export async function postLocationPing(
  actor: ActorContext,
  input: unknown,
): Promise<PostLocationPingResult> {
  const data = parse(postLocationPingSchema, input);

  await requirePermAudited(actor, "tracking.manage_own", "TrackingSession");
  if (!actor.driverId) {
    throw new AuthorizationError("Only drivers can report locations");
  }
  const driverId = actor.driverId;
  const config = await loadTrackingConfig();
  const now = new Date();

  // -- Pre-transaction validation (device payload sanity) -----------
  if (!Number.isFinite(data.latitude) || data.latitude < -90 || data.latitude > 90) {
    throw new DomainValidationError("latitude must be between -90 and 90");
  }
  if (!Number.isFinite(data.longitude) || data.longitude < -180 || data.longitude > 180) {
    throw new DomainValidationError("longitude must be between -180 and 180");
  }
  const maxAccuracyMeters = effectiveMaxAccuracyMeters(config);
  if (
    !Number.isFinite(data.accuracyMeters) ||
    data.accuracyMeters <= 0 ||
    data.accuracyMeters > maxAccuracyMeters
  ) {
    throw new DomainValidationError(
      `accuracyMeters must be greater than 0 and at most ${maxAccuracyMeters}`,
    );
  }
  if (
    data.speedMetersPerSecond != null &&
    (!Number.isFinite(data.speedMetersPerSecond) || data.speedMetersPerSecond < 0)
  ) {
    throw new DomainValidationError("speedMetersPerSecond must be 0 or greater");
  }
  if (
    data.headingDegrees != null &&
    (!Number.isFinite(data.headingDegrees) ||
      data.headingDegrees < 0 ||
      data.headingDegrees > 360)
  ) {
    throw new DomainValidationError("headingDegrees must be between 0 and 360");
  }
  const rawRecordedAt = new Date(data.recordedAt);
  if (Number.isNaN(rawRecordedAt.getTime())) {
    throw new DomainValidationError("recordedAt must be a valid ISO datetime");
  }
  // Future bound: reject beyond 5 minutes (config may tighten,
  // never loosen); within tolerance, clamp to the server clock so
  // a fast device clock cannot mint freshness or a future age.
  if (
    rawRecordedAt.getTime() >
    now.getTime() + effectiveFutureToleranceSeconds(config) * 1000
  ) {
    throw new DomainValidationError("recordedAt is too far in the future");
  }
  const recordedAt =
    rawRecordedAt.getTime() > now.getTime() ? now : rawRecordedAt;

  // -- Ownership pre-check (audited denial) --------------------------
  // The authoritative re-check happens under the row lock inside the
  // transaction; this pre-check exists so a foreign-session ping is
  // audit-logged even though the transaction would roll back.
  const preSession = await prisma.trackingSession.findUnique({
    where: { id: data.trackingSessionId },
  });
  if (!preSession) throw new NotFoundError("Tracking session not found");
  if (preSession.driverId !== driverId) {
    await auditAccessDenied(actor, "TrackingSession", {
      entityId: data.trackingSessionId,
      reason: "tracking_session_not_owned",
    });
    throw new AuthorizationError("This tracking session belongs to another driver");
  }

  // Identity mismatch: log it, then continue as the actor — the
  // supplied driverId never influences identity, scoping or
  // storage. Written only AFTER the permission and ownership
  // checks above: an actor who cannot legitimately ping must not
  // be able to mint append-only audit rows at will (Phase 3
  // security review F-4).
  if (data.driverId != null && data.driverId !== driverId) {
    await prisma.auditLog.create({
      data: {
        actorId: actor.userId,
        actorRole: actor.primaryRole,
        action: "tracking.identity_mismatch",
        entityType: "TrackingSession",
        entityId: data.trackingSessionId,
        after: { suppliedDriverId: data.driverId },
      },
    });
  }

  // -- The ingest transaction ----------------------------------------
  // Order: lock session → re-verify ownership/status → assignment
  // still active → pre-start tolerance → duplicate sequence →
  // identical-coordinates dedupe → rate limit → snapshot tie-break
  // state read → insert ping → conditional snapshot upsert.
  return prisma.$transaction(async (tx) => {
    // (a) Lock the session row — serialises against stop/pause/
    // auto-end, which take the same lock.
    await lockSessionRow(tx, data.trackingSessionId);

    // (b) Reload under the lock; ownership re-verified (authoritative).
    const session = await tx.trackingSession.findUnique({
      where: { id: data.trackingSessionId },
    });
    if (!session) throw new NotFoundError("Tracking session not found");
    if (session.driverId !== driverId) {
      throw new AuthorizationError("This tracking session belongs to another driver");
    }

    // (c) Only an ACTIVE session accepts pings — this is what makes
    // pings after stop/pause/auto-end fail, race-free.
    if (session.status !== "ACTIVE") {
      throw new ConflictError("Tracking session is not active");
    }

    // (d) The assignment must still be in a trackable state.
    if (session.tripId) {
      const trip = await tx.trip.findUnique({
        where: { id: session.tripId },
        select: { status: true },
      });
      if (
        !trip ||
        !(ACTIVE_TRIP_STATUSES_FOR_TRACKING as readonly string[]).includes(trip.status)
      ) {
        throw new ConflictError("The trip is no longer active for tracking");
      }
    } else if (session.deliveryBatchId) {
      const batch = await tx.deliveryBatch.findUnique({
        where: { id: session.deliveryBatchId },
        select: { status: true },
      });
      if (
        !batch ||
        !(ACTIVE_BATCH_STATUSES_FOR_TRACKING as readonly string[]).includes(batch.status)
      ) {
        throw new ConflictError("The batch is no longer active for tracking");
      }
    }

    // (e) Device clock sanity against the session start.
    const earliestRecordedAt =
      session.startedAt.getTime() - config.preStartToleranceSeconds * 1000;
    if (recordedAt.getTime() < earliestRecordedAt) {
      throw new DomainValidationError(
        "recordedAt is before the tracking session started",
      );
    }

    // Freshness helper for this session: cadence-aware, aged from
    // recordedAt (see tracking-freshness.ts). `stationary` widens
    // the Fresh window to the heartbeat cadence.
    const freshnessFor = (input: {
      stationary: boolean;
      lastRecordedAt: Date | null;
      lastReceivedAt: Date | null;
    }): string =>
      computeCadenceFreshness({
        sessionStatus: session.status,
        trackingType: session.trackingType,
        stationary: input.stationary,
        lastRecordedAt: input.lastRecordedAt,
        lastReceivedAt: input.lastReceivedAt,
        now,
        config,
      });
    const resultFor = (
      deduplicated: boolean,
      pingRow: DriverLocationPing,
      freshnessState: string,
      ageBasis: { lastRecordedAt: Date | null; lastReceivedAt: Date | null },
    ): PostLocationPingResult => ({
      deduplicated,
      ping: toLocationPingView(pingRow),
      freshnessState,
      accuracyState: accuracyState(pingRow.accuracyMeters),
      lowAccuracy: isLowAccuracy(pingRow.accuracyMeters),
      positionAgeSeconds: positionAgeSeconds({ ...ageBasis, now }),
    });

    // (f) Duplicate sequence — idempotent replay, NO writes: a
    // replay must never refresh freshness/liveness.
    const duplicate = await tx.driverLocationPing.findUnique({
      where: {
        trackingSessionId_sequenceId: {
          trackingSessionId: data.trackingSessionId,
          sequenceId: data.sequenceId,
        },
      },
    });
    if (duplicate) {
      const snapshot = await tx.driverCurrentLocation.findUnique({
        where: { driverId },
      });
      const ownSnapshot =
        snapshot && snapshot.trackingSessionId === session.id ? snapshot : null;
      return resultFor(
        true,
        duplicate,
        freshnessFor({
          stationary: isStationary({
            latest: duplicate,
            previous: null,
            snapshot: ownSnapshot,
            trackingType: session.trackingType,
            config,
          }),
          lastRecordedAt: ownSnapshot?.lastRecordedAt ?? duplicate.recordedAt,
          lastReceivedAt: ownSnapshot?.lastReceivedAt ?? duplicate.receivedAt,
        }),
        {
          lastRecordedAt: ownSnapshot?.lastRecordedAt ?? duplicate.recordedAt,
          lastReceivedAt: ownSnapshot?.lastReceivedAt ?? duplicate.receivedAt,
        },
      );
    }

    // Last accepted ping for this session (server-clock order).
    const last = await tx.driverLocationPing.findFirst({
      where: { trackingSessionId: data.trackingSessionId },
      orderBy: [{ receivedAt: "desc" }, { sequenceId: "desc" }],
    });

    // (g) Identical coordinates with a NEW sequence — a stationary
    // heartbeat. No new ledger row (deduplicated), but the snapshot
    // IS touched so freshness/liveness refresh instead of the
    // device reading Delayed/Stale forever while heartbeating.
    // Touch rules: at most once per minPingInterval (spam cannot
    // mint liveness faster than the ping floor); lastRecordedAt
    // only moves forward to the heartbeat's own recordedAt (an old
    // resent fix touches receivedAt only and freshness still ages
    // from the old recordedAt — honest position age); accuracy
    // updates only when the heartbeat fix is at least as new as
    // the snapshot's.
    if (last && data.latitude === last.latitude && data.longitude === last.longitude) {
      const snapshot = await tx.driverCurrentLocation.findUnique({
        where: { driverId },
      });
      const ownSnapshot =
        snapshot && snapshot.trackingSessionId === session.id ? snapshot : null;
      let touchedRecordedAt = ownSnapshot?.lastRecordedAt ?? last.recordedAt;
      let touchedReceivedAt = ownSnapshot?.lastReceivedAt ?? last.receivedAt;
      const touchDue =
        now.getTime() - touchedReceivedAt.getTime() >=
        config.minPingIntervalSeconds * 1000;
      if (touchDue) {
        const fixIsNewer = recordedAt.getTime() >= touchedRecordedAt.getTime();
        touchedRecordedAt = fixIsNewer ? recordedAt : touchedRecordedAt;
        touchedReceivedAt = now;
        const freshnessState = freshnessFor({
          stationary: true,
          lastRecordedAt: touchedRecordedAt,
          lastReceivedAt: touchedReceivedAt,
        });
        const snapshotData = {
          trackingSessionId: session.id,
          latitude: data.latitude,
          longitude: data.longitude,
          accuracyMeters: fixIsNewer
            ? data.accuracyMeters
            : (ownSnapshot?.accuracyMeters ?? last.accuracyMeters),
          lastRecordedAt: touchedRecordedAt,
          lastReceivedAt: touchedReceivedAt,
          freshnessState,
          activeTripId: session.tripId,
          activeBatchId: session.deliveryBatchId,
        };
        await tx.driverCurrentLocation.upsert({
          where: { driverId },
          create: { driverId, ...snapshotData },
          update: snapshotData,
        });
        return resultFor(true, last, freshnessState, {
          lastRecordedAt: touchedRecordedAt,
          lastReceivedAt: touchedReceivedAt,
        });
      }
      return resultFor(
        true,
        last,
        freshnessFor({
          stationary: true,
          lastRecordedAt: touchedRecordedAt,
          lastReceivedAt: touchedReceivedAt,
        }),
        {
          lastRecordedAt: touchedRecordedAt,
          lastReceivedAt: touchedReceivedAt,
        },
      );
    }

    // (h) Rate limit on the server receive clock.
    if (
      last &&
      now.getTime() - last.receivedAt.getTime() < config.minPingIntervalSeconds * 1000
    ) {
      throw new RateLimitError(
        `Location updates are limited to one every ${config.minPingIntervalSeconds} seconds`,
      );
    }

    // Snapshot tie-break state, read BEFORE the insert: whether the
    // incoming fix is newer than the snapshot, and — for an equal
    // recordedAt — the sequenceId of the ping that set the snapshot
    // (the max sequence at the snapshot's recordedAt on the
    // snapshot's own session). Reading after the insert would find
    // the new ping itself and the tie-break could never win.
    const snapshot = await tx.driverCurrentLocation.findUnique({
      where: { driverId },
    });
    let snapshotShouldUpdate = false;
    if (!snapshot) {
      snapshotShouldUpdate = true;
    } else if (snapshot.trackingSessionId !== session.id) {
      // The snapshot belongs to a superseded (ended) session.
      // SequenceIds are per-session and restart, so they are not
      // comparable across sessions: the live session's fix wins on
      // an equal recordedAt, and only a strictly older fix loses
      // (Phase 3 security review F-2).
      snapshotShouldUpdate =
        recordedAt.getTime() >= snapshot.lastRecordedAt.getTime();
    } else if (recordedAt.getTime() > snapshot.lastRecordedAt.getTime()) {
      snapshotShouldUpdate = true;
    } else if (recordedAt.getTime() === snapshot.lastRecordedAt.getTime()) {
      const snapshotPing = await tx.driverLocationPing.findFirst({
        where: {
          trackingSessionId: snapshot.trackingSessionId,
          recordedAt: snapshot.lastRecordedAt,
        },
        orderBy: { sequenceId: "desc" },
        select: { sequenceId: true },
      });
      if (snapshotPing && data.sequenceId > snapshotPing.sequenceId) {
        snapshotShouldUpdate = true;
      }
    }

    // (i) Insert the ping (server receive clock stamped here).
    const ping = await tx.driverLocationPing.create({
      data: {
        trackingSessionId: data.trackingSessionId,
        driverId,
        latitude: data.latitude,
        longitude: data.longitude,
        accuracyMeters: data.accuracyMeters,
        speedMetersPerSecond: data.speedMetersPerSecond ?? null,
        headingDegrees: data.headingDegrees ?? null,
        recordedAt,
        receivedAt: now,
        sequenceId: data.sequenceId,
        source: "BROWSER",
      },
    });

    // (j) Snapshot upsert — only when the incoming fix is newer
    // than what the snapshot already holds (out-of-order device
    // replays must not rewind the live position).
    let freshnessState: string;
    if (snapshotShouldUpdate) {
      // Freshness ages from recordedAt: an hours-old first fix
      // received now is Delayed/Stale, never Fresh.
      freshnessState = freshnessFor({
        stationary: isStationary({
          latest: {
            latitude: data.latitude,
            longitude: data.longitude,
            speedMetersPerSecond: data.speedMetersPerSecond ?? null,
            recordedAt,
            receivedAt: now,
          },
          previous: last,
          snapshot:
            snapshot && snapshot.trackingSessionId === session.id ? snapshot : null,
          trackingType: session.trackingType,
          config,
        }),
        lastRecordedAt: recordedAt,
        lastReceivedAt: now,
      });
      const snapshotData = {
        trackingSessionId: session.id,
        latitude: data.latitude,
        longitude: data.longitude,
        accuracyMeters: data.accuracyMeters,
        lastRecordedAt: recordedAt,
        lastReceivedAt: now,
        freshnessState,
        activeTripId: session.tripId,
        activeBatchId: session.deliveryBatchId,
      };
      await tx.driverCurrentLocation.upsert({
        where: { driverId },
        create: { driverId, ...snapshotData },
        update: snapshotData,
      });
    } else {
      freshnessState = freshnessFor({
        stationary: isStationary({
          latest: last,
          previous: null,
          snapshot:
            snapshot && snapshot.trackingSessionId === session.id ? snapshot : null,
          trackingType: session.trackingType,
          config,
        }),
        lastRecordedAt: snapshot?.lastRecordedAt ?? null,
        lastReceivedAt: snapshot?.lastReceivedAt ?? null,
      });
    }

    return resultFor(false, ping, freshnessState, {
      lastRecordedAt: snapshotShouldUpdate
        ? recordedAt
        : (snapshot?.lastRecordedAt ?? recordedAt),
      lastReceivedAt: snapshotShouldUpdate
        ? now
        : (snapshot?.lastReceivedAt ?? now),
    });
  });
}

// ---------------------------------------------------------------------------
// Stop / pause / resume
// ---------------------------------------------------------------------------

/**
 * Stop a session. Two modes:
 * - Driver stop: the owning driver with tracking.manage_own.
 * - Supervisor stop: an operations.live_view holder who is unscoped
 *   or a member of the session's origin/destination warehouse;
 *   always writes the extra `tracking.session_stopped_supervisor`
 *   audit row alongside the generic stop audit.
 */
export async function stopTrackingSession(
  actor: ActorContext,
  sessionId: string,
): Promise<TrackingSessionView> {
  const session = await loadSessionOr404(sessionId);

  const isOwner = actor.driverId != null && session.driverId === actor.driverId;
  let endReason: TrackingEndReason;
  let isSupervisorStop = false;
  if (isOwner) {
    await requirePermAudited(actor, "tracking.manage_own", "TrackingSession");
    endReason = "DRIVER";
  } else if (hasPermission(actor, "operations.live_view")) {
    const inScope =
      isUnscoped(actor) ||
      actor.warehouseIds.includes(session.originWarehouseId) ||
      (session.destinationWarehouseId != null &&
        actor.warehouseIds.includes(session.destinationWarehouseId));
    if (!inScope) {
      await auditAccessDenied(actor, "TrackingSession", {
        entityId: sessionId,
        warehouseId: session.originWarehouseId,
        reason: "tracking_stop_out_of_scope",
      });
      throw new AuthorizationError(
        "This tracking session is outside your warehouse scope",
      );
    }
    endReason = "SUPERVISOR";
    isSupervisorStop = true;
  } else {
    await auditAccessDenied(actor, "TrackingSession", {
      entityId: sessionId,
      reason: "tracking_stop_not_authorized",
    });
    throw new AuthorizationError("You are not authorized to stop this tracking session");
  }

  const now = new Date();
  const updated = await prisma.$transaction(async (tx) => {
    await lockSessionRow(tx, sessionId);
    const fresh = await tx.trackingSession.findUnique({ where: { id: sessionId } });
    if (!fresh) throw new NotFoundError("Tracking session not found");
    if (fresh.status !== "ACTIVE" && fresh.status !== "PAUSED") {
      throw new ConflictError(`Tracking session is ${fresh.status} — it cannot be stopped`);
    }
    const row = await tx.trackingSession.update({
      where: { id: sessionId },
      data: { status: "ENDED", endedAt: now, endReason },
    });
    await clearSnapshotOnEndInTx(tx, fresh.driverId, sessionId);
    return row;
  });

  await auditOps(actor, "tracking.session_stopped", "TrackingSession", sessionId, {
    warehouseId: session.originWarehouseId,
    after: { endReason },
  });
  if (isSupervisorStop) {
    await auditOps(
      actor,
      "tracking.session_stopped_supervisor",
      "TrackingSession",
      sessionId,
      {
        warehouseId: session.originWarehouseId,
        after: { endReason, driverId: session.driverId },
      },
    );
  }
  return toTrackingSessionView(updated);
}

/** Owner-driver only: ACTIVE → PAUSED under the row lock. Pings are
 *  rejected while PAUSED (the ingest gate requires ACTIVE). */
export async function pauseTrackingSession(
  actor: ActorContext,
  sessionId: string,
): Promise<TrackingSessionView> {
  await requirePermAudited(actor, "tracking.manage_own", "TrackingSession");
  if (!actor.driverId) {
    throw new AuthorizationError("Only drivers can pause their tracking session");
  }
  const session = await loadSessionOr404(sessionId);
  if (session.driverId !== actor.driverId) {
    await auditAccessDenied(actor, "TrackingSession", {
      entityId: sessionId,
      reason: "tracking_session_not_owned",
    });
    throw new AuthorizationError("This tracking session belongs to another driver");
  }
  const updated = await prisma.$transaction(async (tx) => {
    await lockSessionRow(tx, sessionId);
    const fresh = await tx.trackingSession.findUnique({ where: { id: sessionId } });
    if (!fresh) throw new NotFoundError("Tracking session not found");
    if (fresh.status !== "ACTIVE") {
      throw new ConflictError(`Only an ACTIVE session can be paused (current: ${fresh.status})`);
    }
    const row = await tx.trackingSession.update({
      where: { id: sessionId },
      data: { status: "PAUSED" },
    });
    await markSnapshotOfflineInTx(tx, fresh.driverId, sessionId);
    return row;
  });
  await auditOps(actor, "tracking.session_paused", "TrackingSession", sessionId, {
    warehouseId: session.originWarehouseId,
  });
  return toTrackingSessionView(updated);
}

/** Owner-driver only: PAUSED → ACTIVE under the row lock. */
export async function resumeTrackingSession(
  actor: ActorContext,
  sessionId: string,
): Promise<TrackingSessionView> {
  await requirePermAudited(actor, "tracking.manage_own", "TrackingSession");
  if (!actor.driverId) {
    throw new AuthorizationError("Only drivers can resume their tracking session");
  }
  const session = await loadSessionOr404(sessionId);
  if (session.driverId !== actor.driverId) {
    await auditAccessDenied(actor, "TrackingSession", {
      entityId: sessionId,
      reason: "tracking_session_not_owned",
    });
    throw new AuthorizationError("This tracking session belongs to another driver");
  }
  let updated: TrackingSession;
  try {
    updated = await prisma.$transaction(async (tx) => {
      await lockSessionRow(tx, sessionId);
      const fresh = await tx.trackingSession.findUnique({ where: { id: sessionId } });
      if (!fresh) throw new NotFoundError("Tracking session not found");
      if (fresh.status !== "PAUSED") {
        throw new ConflictError(`Only a PAUSED session can be resumed (current: ${fresh.status})`);
      }
      // Re-validate the assignment under the lock (Phase 4
      // security review F1): a session whose trip/batch reached a
      // terminal state while paused — via any path that did not
      // run the auto-end hook — must not be resurrected. The ping
      // gate would refuse its locations anyway; resume refuses
      // first so the driver is not left holding a zombie ACTIVE
      // session that blocks a legitimate start.
      if (fresh.tripId) {
        const trip = await tx.trip.findUnique({
          where: { id: fresh.tripId },
          select: { status: true },
        });
        if (
          !trip ||
          !(ACTIVE_TRIP_STATUSES_FOR_TRACKING as readonly string[]).includes(trip.status)
        ) {
          throw new ConflictError("The trip is no longer active for tracking");
        }
      } else if (fresh.deliveryBatchId) {
        const batch = await tx.deliveryBatch.findUnique({
          where: { id: fresh.deliveryBatchId },
          select: { status: true },
        });
        if (
          !batch ||
          !(ACTIVE_BATCH_STATUSES_FOR_TRACKING as readonly string[]).includes(batch.status)
        ) {
          throw new ConflictError("The batch is no longer active for tracking");
        }
      }
      const row = await tx.trackingSession.update({
        where: { id: sessionId },
        data: { status: "ACTIVE" },
      });
      return row;
    });
  } catch (error) {
    // Any unique violation inside this transaction is the
    // one-active-session partial index firing on the UPDATE path
    // (its P2002 metadata does not name the index the way the
    // INSERT path does — Phase 3 security review F-1); the update
    // touches nothing else unique. Translate it to the same 409
    // the start path returns instead of leaking a raw Prisma error.
    if (isUniqueViolation(error)) {
      throw new ConflictError("You already have an active tracking session");
    }
    throw error;
  }
  await auditOps(actor, "tracking.session_resumed", "TrackingSession", sessionId, {
    warehouseId: session.originWarehouseId,
  });
  return toTrackingSessionView(updated);
}

// ---------------------------------------------------------------------------
// Own tracking state (Phase 4 driver panel)
// ---------------------------------------------------------------------------

/** An assignment the actor could start tracking right now. Own
 *  data only: the assignment belongs to the actor's driver profile
 *  by construction of the queries below. No package, recipient, or
 *  other-driver fields are included. */
export interface OwnTrackingAssignmentSummary {
  kind: "TRIP" | "BATCH";
  tripId: string | null;
  deliveryBatchId: string | null;
  trackingType: string;
  label: string;
  originWarehouseCode: string;
  originWarehouseName: string;
  destinationWarehouseCode: string | null;
  destinationWarehouseName: string | null;
  status: string;
  packageCount: number;
  completedCount: number | null;
}

export interface OwnTrackingLastPing {
  recordedAt: string;
  receivedAt: string;
  accuracyMeters: number;
  freshnessState: string;
  accuracyState: AccuracyState;
  lowAccuracy: boolean;
  positionAgeSeconds: number | null;
}

export interface OwnTrackingState {
  /** The actor's most recent session in any state, or null. The
   *  panel derives its display from this plus eligibility: an
   *  ACTIVE/PAUSED session is live; an ENDED one is shown with its
   *  end reason unless a fresh assignment is waiting to start. */
  session: TrackingSessionView | null;
  /** Summary of the live (ACTIVE/PAUSED) session's own assignment,
   *  when that assignment is still in a trackable state. */
  sessionAssignment: OwnTrackingAssignmentSummary | null;
  eligibleAssignments: OwnTrackingAssignmentSummary[];
  lastPing: OwnTrackingLastPing | null;
  clientConfig: TrackingClientConfig;
}

/**
 * Everything the driver/rider tracking panel needs, for the actor
 * and nobody else: identity comes from the authenticated session
 * (actor.driverId), every query is keyed by it, and the response
 * carries no other driver's data and no recipient PII.
 */
export async function getOwnTrackingState(
  actor: ActorContext,
): Promise<OwnTrackingState> {
  await requirePermAudited(actor, "tracking.manage_own", "TrackingSession");
  const config = await loadTrackingConfig();
  const clientConfig = toTrackingClientConfig(config);
  if (!actor.driverId) {
    return {
      session: null,
      sessionAssignment: null,
      eligibleAssignments: [],
      lastPing: null,
      clientConfig,
    };
  }
  const driverId = actor.driverId;
  const now = new Date();

  const session = await prisma.trackingSession.findFirst({
    where: { driverId },
    orderBy: { startedAt: "desc" },
  });
  const liveSession =
    session && (session.status === "ACTIVE" || session.status === "PAUSED")
      ? session
      : null;

  const [trips, batches] = await Promise.all([
    prisma.trip.findMany({
      where: {
        driverId,
        status: { in: [...ACTIVE_TRIP_STATUSES_FOR_TRACKING] },
      },
      include: {
        transfer: {
          include: {
            originWarehouse: { select: { code: true, name: true } },
            destinationWarehouse: { select: { code: true, name: true } },
            _count: { select: { items: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
    }),
    prisma.deliveryBatch.findMany({
      where: {
        riderId: driverId,
        status: { in: [...ACTIVE_BATCH_STATUSES_FOR_TRACKING] },
      },
      include: {
        warehouse: { select: { code: true, name: true } },
        assignments: { select: { completedAt: true } },
      },
      orderBy: { createdAt: "desc" },
    }),
  ]);

  const eligibleAssignments: OwnTrackingAssignmentSummary[] = [];
  let sessionAssignment: OwnTrackingAssignmentSummary | null = null;
  for (const trip of trips) {
    const summary: OwnTrackingAssignmentSummary = {
      kind: "TRIP",
      tripId: trip.id,
      deliveryBatchId: null,
      trackingType: "LINEHAUL",
      label: trip.tripNumber,
      originWarehouseCode: trip.transfer.originWarehouse.code,
      originWarehouseName: trip.transfer.originWarehouse.name,
      destinationWarehouseCode: trip.transfer.destinationWarehouse.code,
      destinationWarehouseName: trip.transfer.destinationWarehouse.name,
      status: trip.status,
      packageCount: trip.transfer._count.items,
      completedCount: null,
    };
    if (liveSession && liveSession.tripId === trip.id) sessionAssignment = summary;
    else eligibleAssignments.push(summary);
  }
  for (const batch of batches) {
    const summary: OwnTrackingAssignmentSummary = {
      kind: "BATCH",
      tripId: null,
      deliveryBatchId: batch.id,
      trackingType: batch.kind === "PICKUP" ? "PICKUP" : "DELIVERY",
      label: `${batch.warehouse.code} · ${batch.batchDate.toISOString().slice(0, 10)}`,
      originWarehouseCode: batch.warehouse.code,
      originWarehouseName: batch.warehouse.name,
      destinationWarehouseCode: null,
      destinationWarehouseName: null,
      status: batch.status,
      packageCount: batch.assignments.length,
      completedCount: batch.assignments.filter((a) => a.completedAt !== null).length,
    };
    if (liveSession && liveSession.deliveryBatchId === batch.id) {
      sessionAssignment = summary;
    } else {
      eligibleAssignments.push(summary);
    }
  }

  let lastPing: OwnTrackingLastPing | null = null;
  if (session) {
    const snapshot = await prisma.driverCurrentLocation.findUnique({
      where: { driverId },
    });
    if (snapshot && snapshot.trackingSessionId === session.id) {
      // Stationary evidence from the newest two pings of the
      // driver's OWN session only.
      const recent = await prisma.driverLocationPing.findMany({
        where: { trackingSessionId: session.id },
        orderBy: [{ receivedAt: "desc" }, { sequenceId: "desc" }],
        take: 2,
      });
      lastPing = {
        recordedAt: snapshot.lastRecordedAt.toISOString(),
        receivedAt: snapshot.lastReceivedAt.toISOString(),
        accuracyMeters: snapshot.accuracyMeters,
        freshnessState: computeCadenceFreshness({
          sessionStatus: session.status,
          trackingType: session.trackingType,
          stationary: isStationary({
            latest: recent[0] ?? null,
            previous: recent[1] ?? null,
            snapshot,
            trackingType: session.trackingType,
            config,
          }),
          lastRecordedAt: snapshot.lastRecordedAt,
          lastReceivedAt: snapshot.lastReceivedAt,
          now,
          config,
        }),
        accuracyState: accuracyState(snapshot.accuracyMeters),
        lowAccuracy: isLowAccuracy(snapshot.accuracyMeters),
        positionAgeSeconds: positionAgeSeconds({
          lastRecordedAt: snapshot.lastRecordedAt,
          lastReceivedAt: snapshot.lastReceivedAt,
          now,
        }),
      };
    }
  }

  return {
    session: session ? toTrackingSessionView(session) : null,
    sessionAssignment,
    eligibleAssignments,
    lastPing,
    clientConfig,
  };
}

// ---------------------------------------------------------------------------
// Assignment-completion auto-end hook (called inside the caller's tx)
// ---------------------------------------------------------------------------

/**
 * End every ACTIVE/PAUSED session bound to the given assignment.
 * Runs inside the caller's transaction (transfer receiving /
 * cancellation, batch close / cancel) and takes the same session
 * row lock as the ping path, so an in-flight ping either lands
 * before the end or fails the ACTIVE gate after it. Safe no-op when
 * no session exists.
 */
export async function endTrackingSessionsInTx(
  tx: Tx,
  target: { tripId?: string; deliveryBatchId?: string },
  endReason: "ASSIGNMENT_COMPLETED" | "ASSIGNMENT_CANCELLED" | "REASSIGNED",
): Promise<void> {
  if (!target.tripId && !target.deliveryBatchId) return;
  const sessions = await tx.trackingSession.findMany({
    where: {
      ...(target.tripId ? { tripId: target.tripId } : {}),
      ...(target.deliveryBatchId ? { deliveryBatchId: target.deliveryBatchId } : {}),
      status: { in: ["ACTIVE", "PAUSED"] },
    },
    select: { id: true, driverId: true },
  });
  if (sessions.length === 0) return;
  const now = new Date();
  for (const candidate of sessions) {
    await lockSessionRow(tx, candidate.id);
    const fresh = await tx.trackingSession.findUnique({
      where: { id: candidate.id },
      select: { status: true, driverId: true },
    });
    if (!fresh || (fresh.status !== "ACTIVE" && fresh.status !== "PAUSED")) continue;
    await tx.trackingSession.update({
      where: { id: candidate.id },
      data: { status: "ENDED", endedAt: now, endReason },
    });
    await clearSnapshotOnEndInTx(tx, fresh.driverId, candidate.id);
  }
}

// ---------------------------------------------------------------------------
// Maintenance sweeps
// ---------------------------------------------------------------------------

/**
 * End abandoned sessions: ACTIVE/PAUSED sessions whose assignment
 * is terminal, or whose last activity (session start, latest ping
 * receive time, or the live snapshot's receive time) is older than
 * the configured abandonment window. Each session ends in its own
 * transaction under the row lock, with a system AuditLog row
 * (actorId null). Returns the number of sessions ended.
 *
 * With `dryRun: true` nothing is written: the return value is the
 * number of sessions that WOULD have been ended.
 */
export async function expireAbandonedTrackingSessions(
  now: Date = new Date(),
  options: { dryRun?: boolean } = {},
): Promise<number> {
  const config = await loadTrackingConfig();
  const cutoff = new Date(now.getTime() - config.abandonedSessionMinutes * 60_000);
  const terminalTripStatuses: string[] = [...TERMINAL_TRIP_STATUSES];
  const terminalBatchStatuses: string[] = [...TERMINAL_BATCH_STATUSES];
  const expired: Prisma.TrackingSessionWhereInput = {
    status: { in: ["ACTIVE", "PAUSED"] },
    OR: [
      { trip: { status: { in: terminalTripStatuses } } },
      { deliveryBatch: { status: { in: terminalBatchStatuses } } },
      {
        startedAt: { lt: cutoff },
        pings: { none: { receivedAt: { gte: cutoff } } },
        currentLocations: { none: { lastReceivedAt: { gte: cutoff } } },
      },
    ],
  };
  if (options.dryRun) return prisma.trackingSession.count({ where: expired });

  let ended = 0;
  let afterId: string | undefined;
  const pageSize = 100;
  for (;;) {
    const candidates: { id: string }[] = await prisma.trackingSession.findMany({
      where: { ...expired, ...(afterId ? { id: { gt: afterId } } : {}) },
      select: { id: true },
      orderBy: { id: "asc" },
      take: pageSize,
    });
    for (const { id } of candidates) {
      const didEnd = await prisma.$transaction(async (tx) => {
        await lockSessionRow(tx, id);
        // Ping ingestion uses this same lock. Activity committed while
        // the sweep was waiting must be visible to the expiry decision.
        const session = await tx.trackingSession.findFirst({
          where: { id, ...expired },
          select: {
            driverId: true,
            originWarehouseId: true,
            startedAt: true,
            trip: { select: { status: true } },
            deliveryBatch: { select: { status: true } },
            pings: {
              orderBy: { receivedAt: "desc" },
              take: 1,
              select: { receivedAt: true },
            },
            currentLocations: {
              orderBy: { lastReceivedAt: "desc" },
              take: 1,
              select: { lastReceivedAt: true },
            },
          },
        });
        if (!session) return false;
        const assignmentTerminal =
          (session.trip !== null && terminalTripStatuses.includes(session.trip.status)) ||
          (session.deliveryBatch !== null && terminalBatchStatuses.includes(session.deliveryBatch.status));
        const lastActivity = Math.max(
          session.startedAt.getTime(),
          session.pings[0]?.receivedAt.getTime() ?? -Infinity,
          session.currentLocations[0]?.lastReceivedAt.getTime() ?? -Infinity,
        );
        await tx.trackingSession.update({
          where: { id },
          data: { status: "ENDED", endedAt: now, endReason: "EXPIRED" },
        });
        await clearSnapshotOnEndInTx(tx, session.driverId, id);
        await tx.auditLog.create({
          data: {
            actorId: null,
            actorRole: null,
            action: "tracking.session_expired",
            entityType: "TrackingSession",
            entityId: id,
            warehouseId: session.originWarehouseId,
            after: {
              endReason: "EXPIRED",
              assignmentTerminal,
              lastActivityAt: new Date(lastActivity).toISOString(),
            },
          },
        });
        return true;
      });
      if (didEnd) ended++;
    }
    if (candidates.length < pageSize) break;
    afterId = candidates[candidates.length - 1]!.id;
  }
  return ended;
}

/** Default/max rows per delete batch in the retention sweeps —
 *  bounded deletes so a huge backlog never becomes one giant
 *  transaction/lock. */
export const TRACKING_PRUNE_BATCH_SIZE = 1_000;
const TRACKING_PRUNE_BATCH_MAX = 5_000;

function pruneBatchSize(requested?: number): number {
  if (!requested || !Number.isFinite(requested)) return TRACKING_PRUNE_BATCH_SIZE;
  return Math.min(TRACKING_PRUNE_BATCH_MAX, Math.max(1, Math.floor(requested)));
}

/**
 * Retention sweep: delete location pings received longer ago than
 * the configured retention window, in bounded batches (select ids,
 * delete by id, repeat until a short batch). Sessions are never
 * touched; snapshots have their own sweep below.
 *
 * With `dryRun: true` nothing is deleted: `deleted` reports the
 * number of pings that WOULD have been deleted (the same
 * `receivedAt < threshold` match the real sweep uses, so a ping
 * exactly at the threshold age is kept in both modes).
 */
export async function pruneExpiredLocationPings(
  now: Date = new Date(),
  options: { dryRun?: boolean; batchSize?: number } = {},
): Promise<{ deleted: number }> {
  const config = await loadTrackingConfig();
  const threshold = new Date(now.getTime() - config.retentionDays * 24 * 60 * 60 * 1000);
  if (options.dryRun) {
    const count = await prisma.driverLocationPing.count({
      where: { receivedAt: { lt: threshold } },
    });
    return { deleted: count };
  }
  const batchSize = pruneBatchSize(options.batchSize);
  let deleted = 0;
  for (;;) {
    const batch = await prisma.driverLocationPing.findMany({
      where: { receivedAt: { lt: threshold } },
      select: { id: true },
      orderBy: { receivedAt: "asc" },
      take: batchSize,
    });
    if (batch.length === 0) break;
    const result = await prisma.driverLocationPing.deleteMany({
      where: { id: { in: batch.map((row) => row.id) } },
    });
    deleted += result.count;
    if (batch.length < batchSize) break;
  }
  return { deleted };
}

/**
 * Snapshot retention sweep: coordinates do not outlive tracking.
 * Deletes, in bounded batches, every DriverCurrentLocation whose
 * session has ENDED (legacy rows from before clear-on-end, or any
 * end path that missed it) or whose last receipt is older than
 * the retention window (e.g. a long-paused session). A live
 * session's recent snapshot is never touched. Dry-run counts only.
 */
export async function pruneExpiredLocationSnapshots(
  now: Date = new Date(),
  options: { dryRun?: boolean; batchSize?: number } = {},
): Promise<{ deleted: number }> {
  const config = await loadTrackingConfig();
  const threshold = new Date(now.getTime() - config.retentionDays * 24 * 60 * 60 * 1000);
  const where: Prisma.DriverCurrentLocationWhereInput = {
    OR: [
      { trackingSession: { status: "ENDED" } },
      { lastReceivedAt: { lt: threshold } },
    ],
  };
  if (options.dryRun) {
    const count = await prisma.driverCurrentLocation.count({ where });
    return { deleted: count };
  }
  const batchSize = pruneBatchSize(options.batchSize);
  let deleted = 0;
  for (;;) {
    // A ping can refresh or rebind the same snapshot id between selection
    // and deletion. Compare both fields on the target row so PostgreSQL
    // rechecks them if the DELETE waits for a simultaneous update.
    const [batch] = await prisma.$queryRaw<{ selected: number; removed: number }[]>`
      WITH expired AS (
        SELECT loc.id, loc."trackingSessionId", loc."lastReceivedAt"
        FROM "app"."DriverCurrentLocation" loc
        JOIN "app"."TrackingSession" s ON s.id = loc."trackingSessionId"
        WHERE s.status = 'ENDED' OR loc."lastReceivedAt" < ${threshold}
        ORDER BY loc."lastReceivedAt", loc.id
        LIMIT ${batchSize}
      ), removed AS (
        DELETE FROM "app"."DriverCurrentLocation" loc USING expired
        WHERE loc.id = expired.id
          AND loc."trackingSessionId" = expired."trackingSessionId"
          AND loc."lastReceivedAt" = expired."lastReceivedAt"
        RETURNING loc.id
      )
      SELECT (SELECT count(*)::int FROM expired) AS selected, count(*)::int AS removed FROM removed
    `;
    deleted += batch.removed;
    if (batch.selected < batchSize) break;
  }
  return { deleted };
}
