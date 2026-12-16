/**
 * Cadence-aware GPS freshness + accuracy classification (Team E).
 *
 * Pure functions only — no Prisma, no server-only — so the rules are
 * unit-testable and shared by the tracking write path and the
 * live-operations read path.
 *
 * Honesty rules:
 * - Freshness age is measured from `recordedAt` (when the device
 *   measured the position), capped at `receivedAt` so a future
 *   device clock can never make a position look fresher than its
 *   receipt. An hours-old first fix received just now is therefore
 *   Delayed/Stale, never Fresh.
 * - The Fresh window matches the reporting cadence for the
 *   movement kind, plus a fixed grace for network/poll jitter:
 *   rider (PICKUP/DELIVERY) 150s, linehaul 240s, stationary
 *   heartbeat 600s (all from the server tracking config). A
 *   stationary device heartbeating every 600s is not permanently
 *   Delayed; a moving rider silent for 10 minutes is not Fresh.
 * - Accuracy worse than 1 km is flagged LOW (the position is a
 *   rough area, not a point); accuracy worse than 10 km is
 *   rejected at ingest regardless of operator config.
 */

import type { TrackingConfig } from "@/lib/tracking/config";
import type { FreshnessState } from "@/lib/tracking/domain";

/** Accuracy strictly above this is flagged low-accuracy. */
export const LOW_ACCURACY_THRESHOLD_METERS = 1_000;
/** Hard ingest cap: accuracy above this is rejected outright. */
export const MAX_ACCURACY_METERS_HARD_CAP = 10_000;
/** Hard cap on future recordedAt tolerance (5 minutes). */
export const FUTURE_RECORDED_AT_TOLERANCE_SECONDS_CAP = 300;
/** Grace added to the cadence for network + poll jitter. */
export const FRESHNESS_GRACE_SECONDS = 60;
/** Speed at/below which a fix counts as stationary (m/s). */
export const STATIONARY_SPEED_MPS = 0.5;

export type AccuracyState = "OK" | "LOW";

export function accuracyState(accuracyMeters: number): AccuracyState {
  return accuracyMeters > LOW_ACCURACY_THRESHOLD_METERS ? "LOW" : "OK";
}

export function isLowAccuracy(accuracyMeters: number): boolean {
  return accuracyState(accuracyMeters) === "LOW";
}

/** Effective ingest accuracy cap: operator config may tighten the
 *  10 km hard cap, never loosen it. */
export function effectiveMaxAccuracyMeters(config: TrackingConfig): number {
  return Math.min(config.maxAccuracyMeters, MAX_ACCURACY_METERS_HARD_CAP);
}

/** Effective future-timestamp tolerance: config may tighten the
 *  5-minute hard cap, never loosen it. */
export function effectiveFutureToleranceSeconds(config: TrackingConfig): number {
  return Math.min(
    config.futureTimestampToleranceSeconds,
    FUTURE_RECORDED_AT_TOLERANCE_SECONDS_CAP,
  );
}

/** Reporting cadence (seconds) that applies to this movement. */
export function cadenceSeconds(input: {
  trackingType: string;
  stationary: boolean;
  config: TrackingConfig;
}): number {
  if (input.stationary) return input.config.stationaryHeartbeatSeconds;
  if (input.trackingType === "LINEHAUL") {
    return input.config.linehaulMovingIntervalSeconds;
  }
  return input.config.riderMovingIntervalSeconds;
}

/** Fresh window: one cadence plus grace. */
export function freshWithinSeconds(input: {
  trackingType: string;
  stationary: boolean;
  config: TrackingConfig;
}): number {
  return cadenceSeconds(input) + FRESHNESS_GRACE_SECONDS;
}

/** Delayed window: the operator's delayed bound, but never shorter
 *  than fresh + one more cadence (a stationary device gets a full
 *  extra heartbeat cycle before it reads Stale). */
export function delayedWithinSeconds(input: {
  trackingType: string;
  stationary: boolean;
  config: TrackingConfig;
}): number {
  return Math.max(
    input.config.delayedWithinSeconds,
    freshWithinSeconds(input) + cadenceSeconds(input),
  );
}

/**
 * Age of the position itself, in seconds: from recordedAt, capped
 * at receivedAt (future device clocks cannot mint freshness), and
 * never negative. Null when there is no position.
 */
export function positionAgeSeconds(input: {
  lastRecordedAt: Date | null;
  lastReceivedAt: Date | null;
  now: Date;
}): number | null {
  if (!input.lastRecordedAt) return null;
  const effectiveMs = input.lastReceivedAt
    ? Math.min(input.lastRecordedAt.getTime(), input.lastReceivedAt.getTime())
    : input.lastRecordedAt.getTime();
  return Math.max(0, (input.now.getTime() - effectiveMs) / 1000);
}

export function computeCadenceFreshness(input: {
  sessionStatus: string;
  trackingType: string;
  stationary: boolean;
  lastRecordedAt: Date | null;
  lastReceivedAt: Date | null;
  now: Date;
  config: TrackingConfig;
}): FreshnessState {
  if (input.sessionStatus !== "ACTIVE") return "OFFLINE";
  const age = positionAgeSeconds(input);
  if (age === null) return "OFFLINE";
  if (age <= freshWithinSeconds(input)) return "FRESH";
  if (age <= delayedWithinSeconds(input)) return "DELAYED";
  return "STALE";
}

const EARTH_RADIUS_METERS = 6_371_000;

function haversineMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(a)));
}

export interface StationaryEvidencePing {
  latitude: number;
  longitude: number;
  speedMetersPerSecond: number | null;
  recordedAt: Date;
  receivedAt: Date;
}

/**
 * Decide whether the latest reported position is stationary, from
 * the newest one/two accepted pings plus the snapshot:
 * - latest fix speed at/below the stationary threshold; or
 * - the snapshot was touched after the latest ping was received
 *   with identical coordinates (a deduplicated stationary
 *   heartbeat — the device re-reported the same place); or
 * - the last two fixes are within the movement threshold of each
 *   other across at least one moving cadence (GPS jitter while
 *   parked, each heartbeat landing as a slightly different fix).
 * Anything else is treated as moving — the stricter Fresh window.
 */
export function isStationary(input: {
  latest: StationaryEvidencePing | null;
  previous: StationaryEvidencePing | null;
  snapshot: {
    latitude: number;
    longitude: number;
    lastReceivedAt: Date;
  } | null;
  trackingType: string;
  config: TrackingConfig;
}): boolean {
  const { latest, previous, snapshot } = input;
  if (!latest) return false;
  if (
    latest.speedMetersPerSecond !== null &&
    latest.speedMetersPerSecond <= STATIONARY_SPEED_MPS
  ) {
    return true;
  }
  if (
    snapshot &&
    snapshot.latitude === latest.latitude &&
    snapshot.longitude === latest.longitude &&
    snapshot.lastReceivedAt.getTime() > latest.receivedAt.getTime() + 1_000
  ) {
    return true;
  }
  if (previous) {
    const gapSeconds =
      (latest.recordedAt.getTime() - previous.recordedAt.getTime()) / 1000;
    const movingCadence = cadenceSeconds({
      trackingType: input.trackingType,
      stationary: false,
      config: input.config,
    });
    if (
      gapSeconds >= movingCadence &&
      haversineMeters(
        previous.latitude,
        previous.longitude,
        latest.latitude,
        latest.longitude,
      ) <= input.config.movementThresholdMeters
    ) {
      return true;
    }
  }
  return false;
}

/** Human accuracy label that never understates the radius:
 *  metres under 1 km, one-decimal km at/above it. */
export function formatAccuracy(accuracyMeters: number): string {
  if (!Number.isFinite(accuracyMeters) || accuracyMeters <= 0) return "unknown";
  if (accuracyMeters < 1_000) return `±${Math.round(accuracyMeters)} m`;
  return `±${(accuracyMeters / 1_000).toFixed(1)} km`;
}
