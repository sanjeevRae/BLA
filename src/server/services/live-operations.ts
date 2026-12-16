import "server-only";

import { cachedLiveOps } from "@/server/services/list-cache";

import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db/prisma";
import {
  AuthorizationError,
  hasPermission,
  type ActorContext,
} from "@/lib/auth/actor";
import { NotFoundError } from "@/lib/errors";
import type { TrackingConfig } from "@/lib/tracking/config";
import {
  accuracyState,
  computeCadenceFreshness,
  isLowAccuracy,
  isStationary,
  positionAgeSeconds,
  type AccuracyState,
  type StationaryEvidencePing,
} from "@/server/services/tracking-freshness";
import type { FreshnessState } from "@/lib/tracking/domain";
import {
  auditAccessDenied,
  requirePermAudited,
} from "@/server/services/scoping";
import { loadTrackingConfig } from "@/server/services/tracking";
import { isUnscoped } from "@/server/services/warehouse-ops-shared";

/**
 * Live operations — the Phase 3 (V2) GPS read path for the ops
 * console. Lists the drivers currently being tracked (plus sessions
 * that ended inside the recent window) with their latest known
 * position, and serves the per-session package detail.
 *
 * Data source rule: positions come ONLY from the DriverCurrentLocation
 * snapshot projection (one row per driver, upserted per accepted
 * ping). The ping ledger is queried ONLY for stationary evidence
 * (newest two fixes of already-scoped sessions: speed / heartbeat
 * touch / jitter) so the Fresh window can match the heartbeat
 * cadence — never for coordinates shown on the board, and never
 * for sessions outside the actor's scope.
 *
 * Scope rule: `operations.live_view` (SUPER_ADMIN / ADMIN /
 * WAREHOUSE_ADMIN) gates every read, denials audited. Global actors
 * (warehouse.read_all) see every session; scoped actors see only
 * sessions whose origin OR destination warehouse is one of their
 * memberships. A requested warehouse filter is intersected with that
 * authority — it can narrow, never widen.
 *
 * Bounded reads: the list never loads package rows (counts come
 * from _count / groupBy); the detail loads one bounded page of
 * packages (default 100, max 500) with the total alongside.
 *
 * Privacy rule: the detail view exposes package tracking ids and
 * statuses ONLY — no recipient names, phones, addresses, or
 * per-package COD. Batch COD totals appear only for actors holding
 * finance.read or cod.read, and the field is ABSENT (not null) when
 * the actor may not see it. A→B delivery points (additive) carry
 * coordinates + city/district area ONLY, under the same
 * operations.live_view + warehouse-scope gate as driver coordinates;
 * customer/vendor tracking receives no coordinates at all.
 */

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/** Tracking config loader is shared with the write path:
 *  loadTrackingConfig from services/tracking (SystemSetting override
 *  merged over the defaults in src/lib/tracking/config.ts). */

// ---------------------------------------------------------------------------
// Scope
// ---------------------------------------------------------------------------

export type LiveOpsScope = { global: true } | { warehouseIds: string[] };

/**
 * The permission gate + scope for every live-operations read.
 * Throws (audited) AuthorizationError when the actor lacks
 * operations.live_view. Global actors get `{ global: true }`;
 * everyone else is scoped to their active warehouse memberships.
 */
export async function liveOpsScope(actor: ActorContext): Promise<LiveOpsScope> {
  await requirePermAudited(actor, "operations.live_view", "LiveOperation");
  if (isUnscoped(actor)) return { global: true };
  return { warehouseIds: [...actor.warehouseIds] };
}

function inScope(
  scope: LiveOpsScope,
  originWarehouseId: string,
  destinationWarehouseId: string | null,
): boolean {
  if ("global" in scope) return true;
  return (
    scope.warehouseIds.includes(originWarehouseId) ||
    (destinationWarehouseId !== null &&
      scope.warehouseIds.includes(destinationWarehouseId))
  );
}

/** The session-scope OR condition for list queries (scoped actors). */
function scopeCondition(scope: LiveOpsScope): Prisma.TrackingSessionWhereInput | null {
  if ("global" in scope) return null;
  return {
    OR: [
      { originWarehouseId: { in: scope.warehouseIds } },
      { destinationWarehouseId: { in: scope.warehouseIds } },
    ],
  };
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export interface LiveOperationWarehouseView {
  warehouseId: string;
  code: string;
  name: string;
}

export interface LiveOperationLocationView {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  /** LOW when accuracy is worse than 1 km — a rough area, not a point. */
  accuracyState: AccuracyState;
  lowAccuracy: boolean;
  lastRecordedAt: string;
  lastReceivedAt: string;
  /** Age of the position itself (from recordedAt), in seconds. */
  positionAgeSeconds: number | null;
  /** True when the device is stationary/heartbeating — its Fresh
   *  window is the heartbeat cadence, not the moving cadence. */
  stationary: boolean;
}

export interface LiveOperationItem {
  trackingSessionId: string;
  driverId: string;
  driverName: string;
  trackingType: string;
  sessionStatus: string;
  tripId: string | null;
  tripNumber: string | null;
  transferId: string | null;
  deliveryBatchId: string | null;
  batchKind: string | null;
  batchDate: string | null;
  origin: LiveOperationWarehouseView;
  destination: LiveOperationWarehouseView | null;
  vehicleRegistration: string | null;
  packageCount: number;
  /** Batch sessions only; null for trips. */
  deliveredCount: number | null;
  /** Batch sessions only; null for trips. */
  remainingCount: number | null;
  /** Batch sessions only, and only when the actor holds finance.read
   *  or cod.read — the key is absent from the object otherwise. */
  codCollectedPaisa?: string;
  location: LiveOperationLocationView | null;
  freshnessState: FreshnessState;
  /**
   * A→B delivery points (additive): still-active DELIVERY assignments
   * on this rider's batch whose package carries delivery coordinates
   * (Package.deliveryLatitude/Longitude) — the red B pins. Batch
   * DELIVERY sessions only; absent for trips/pickups. Same gate as
   * driver coordinates (operations.live_view + warehouse scope);
   * customer/vendor tracking never receives coordinates. Recipient
   * area is city + district only — no name, phone or street address.
   */
  activeDeliveries?: LiveDeliveryPointView[];
  /** Active deliveries with no delivery coordinates on the package —
   *  the board says "delivery location not set"; no pin is invented. */
  deliveryLocationMissingCount?: number;
}

export interface LiveDeliveryPointView {
  shipmentId: string;
  trackingId: string;
  packageId: string;
  deliveryLat: number;
  deliveryLng: number;
  recipientArea: string;
  assignmentStatus: string;
  packageCountAtPoint: number;
}

/**
 * One warehouse in the actor's scope for the always-on map pins.
 * Coordinates come from the PRIMARY WarehouseAddress; lat/lng are
 * null when unset (board lists "location not set", never guesses).
 */
export interface LiveWarehousePinView {
  id: string;
  code: string;
  name: string;
  lat: number | null;
  lng: number | null;
}

export type LiveOperationPackageView =
  | {
      packageId: string;
      trackingId: string;
      packageStatus: string;
      itemStatus: string;
    }
  | {
      packageId: string;
      trackingId: string;
      packageStatus: string;
      assignmentStatus: string;
    };

export interface LiveOperationDetail extends LiveOperationItem {
  packages: LiveOperationPackageView[];
  /** Total packages on the movement (packages is one bounded page). */
  packagesTotal: number;
  packagesLimit: number;
  packagesOffset: number;
  packagesTruncated: boolean;
}

/** Detail package page bounds. */
export const LIVE_OPS_PACKAGE_PAGE_DEFAULT = 100;
export const LIVE_OPS_PACKAGE_PAGE_MAX = 500;

export function clampPackagePage(input?: {
  packageLimit?: number;
  packageOffset?: number;
}): { limit: number; offset: number } {
  const rawLimit = input?.packageLimit;
  const limit =
    rawLimit && Number.isFinite(rawLimit)
      ? Math.min(LIVE_OPS_PACKAGE_PAGE_MAX, Math.max(1, Math.floor(rawLimit)))
      : LIVE_OPS_PACKAGE_PAGE_DEFAULT;
  const rawOffset = input?.packageOffset;
  const offset =
    rawOffset && Number.isFinite(rawOffset) && rawOffset > 0
      ? Math.floor(rawOffset)
      : 0;
  return { limit, offset };
}

// ---------------------------------------------------------------------------
// Row loading
// ---------------------------------------------------------------------------

const warehouseSelect = {
  select: { id: true, code: true, name: true },
} as const;

const liveSessionInclude = {
  driver: { include: { user: { select: { fullName: true } } } },
  originWarehouse: warehouseSelect,
  destinationWarehouse: warehouseSelect,
  trip: {
    include: {
      transfer: {
        include: {
          originWarehouse: warehouseSelect,
          destinationWarehouse: warehouseSelect,
          _count: { select: { items: true } },
        },
      },
      vehicle: { select: { registration: true } },
    },
  },
  deliveryBatch: {
    include: {
      warehouse: warehouseSelect,
      _count: { select: { assignments: true } },
    },
  },
  currentLocations: {
    select: {
      latitude: true,
      longitude: true,
      accuracyMeters: true,
      lastRecordedAt: true,
      lastReceivedAt: true,
    },
  },
} satisfies Prisma.TrackingSessionInclude;

type LiveSessionRow = Prisma.TrackingSessionGetPayload<{
  include: typeof liveSessionInclude;
}>;

/** Assignment statuses that still owe the rider a visit — the same
 *  remaining-work definition as the delivery day summary
 *  (deliveries.ts getRiderDaySummary counts COMPLETED as delivered). */
const REMAINING_ASSIGNMENT_STATUSES: ReadonlySet<string> = new Set([
  "PENDING",
  "ACCEPTED",
  "IN_PROGRESS",
]);

function toWarehouseView(row: {
  id: string;
  code: string;
  name: string;
}): LiveOperationWarehouseView {
  return { warehouseId: row.id, code: row.code, name: row.name };
}

interface BatchCounts {
  delivered: number;
  remaining: number;
}

function toItem(
  row: LiveSessionRow,
  now: Date,
  config: TrackingConfig,
  codByBatchId: ReadonlyMap<string, bigint> | null,
  batchCounts: ReadonlyMap<string, BatchCounts>,
  stationaryBySessionId: ReadonlyMap<string, boolean>,
): LiveOperationItem {
  // The snapshot projection holds at most one row per driver; the
  // relation scopes it to THIS session, so a driver who has since
  // started a newer session yields no snapshot here.
  const snapshot = row.currentLocations[0] ?? null;

  let origin: LiveOperationWarehouseView;
  let destination: LiveOperationWarehouseView | null;
  let packageCount: number;
  let deliveredCount: number | null = null;
  let remainingCount: number | null = null;

  if (row.trip) {
    origin = toWarehouseView(row.trip.transfer.originWarehouse);
    destination = toWarehouseView(row.trip.transfer.destinationWarehouse);
    packageCount = row.trip.transfer._count.items;
  } else if (row.deliveryBatch) {
    origin = toWarehouseView(row.deliveryBatch.warehouse);
    destination = null;
    packageCount = row.deliveryBatch._count.assignments;
    const counts = batchCounts.get(row.deliveryBatch.id);
    deliveredCount = counts?.delivered ?? 0;
    remainingCount = counts?.remaining ?? 0;
  } else {
    // Defensive: a session with neither assignment attached (the
    // schema permits the pair of FKs to both be null mid-creation).
    origin = toWarehouseView(row.originWarehouse);
    destination = row.destinationWarehouse
      ? toWarehouseView(row.destinationWarehouse)
      : null;
    packageCount = 0;
  }

  const item: LiveOperationItem = {
    trackingSessionId: row.id,
    driverId: row.driverId,
    driverName: row.driver.user.fullName,
    trackingType: row.trackingType,
    sessionStatus: row.status,
    tripId: row.tripId,
    tripNumber: row.trip?.tripNumber ?? null,
    transferId: row.trip?.transferId ?? null,
    deliveryBatchId: row.deliveryBatchId,
    batchKind: row.deliveryBatch?.kind ?? null,
    batchDate: row.deliveryBatch
      ? row.deliveryBatch.batchDate.toISOString().slice(0, 10)
      : null,
    origin,
    destination,
    vehicleRegistration: row.trip?.vehicle.registration ?? null,
    packageCount,
    deliveredCount,
    remainingCount,
    location: snapshot
      ? {
          latitude: snapshot.latitude,
          longitude: snapshot.longitude,
          accuracyMeters: snapshot.accuracyMeters,
          accuracyState: accuracyState(snapshot.accuracyMeters),
          lowAccuracy: isLowAccuracy(snapshot.accuracyMeters),
          lastRecordedAt: snapshot.lastRecordedAt.toISOString(),
          lastReceivedAt: snapshot.lastReceivedAt.toISOString(),
          positionAgeSeconds: positionAgeSeconds({
            lastRecordedAt: snapshot.lastRecordedAt,
            lastReceivedAt: snapshot.lastReceivedAt,
            now,
          }),
          stationary: stationaryBySessionId.get(row.id) ?? false,
        }
      : null,
    freshnessState: computeCadenceFreshness({
      sessionStatus: row.status,
      trackingType: row.trackingType,
      stationary: stationaryBySessionId.get(row.id) ?? false,
      lastRecordedAt: snapshot?.lastRecordedAt ?? null,
      lastReceivedAt: snapshot?.lastReceivedAt ?? null,
      now,
      config,
    }),
  };

  // COD: batch sessions only, permitted actors only — absent key
  // (never null) when the actor may not see money.
  if (row.deliveryBatchId && codByBatchId) {
    item.codCollectedPaisa = (
      codByBatchId.get(row.deliveryBatchId) ?? BigInt(0)
    ).toString();
  }
  return item;
}

/** Sum DeliveryCodCollection.collectedPaisa per batch in ONE grouped
 *  query. Returns null when the actor may not read COD at all, which
 *  is what keeps the field absent from every item. */
async function loadCodByBatchId(
  actor: ActorContext,
  batchIds: string[],
): Promise<Map<string, bigint> | null> {
  const mayReadCod =
    hasPermission(actor, "finance.read") || hasPermission(actor, "cod.read");
  if (!mayReadCod || batchIds.length === 0) return null;
  const rows = await prisma.deliveryCodCollection.groupBy({
    by: ["batchId"],
    where: { batchId: { in: batchIds } },
    _sum: { collectedPaisa: true },
  });
  const map = new Map<string, bigint>();
  for (const row of rows) {
    if (row.batchId) map.set(row.batchId, row._sum.collectedPaisa ?? BigInt(0));
  }
  return map;
}

/** Delivered/remaining counts per batch in ONE grouped query —
 *  the list never loads assignment/package rows. */
async function loadBatchCounts(
  batchIds: string[],
): Promise<Map<string, BatchCounts>> {
  const map = new Map<string, BatchCounts>();
  if (batchIds.length === 0) return map;
  const rows = await prisma.deliveryAssignment.groupBy({
    by: ["batchId", "status"],
    where: { batchId: { in: batchIds } },
    _count: { _all: true },
  });
  for (const row of rows) {
    if (!row.batchId) continue;
    const entry = map.get(row.batchId) ?? { delivered: 0, remaining: 0 };
    if (row.status === "COMPLETED") entry.delivered += row._count._all;
    if (REMAINING_ASSIGNMENT_STATUSES.has(row.status)) {
      entry.remaining += row._count._all;
    }
    map.set(row.batchId, entry);
  }
  return map;
}

/** Cap on B pins per batch — a rider day-batch is far smaller; the
 *  cap only guards a pathological batch from bloating the poll. */
export const LIVE_OPS_DELIVERY_POINT_CAP = 100;

interface BatchDeliveryPoints {
  points: LiveDeliveryPointView[];
  missingCount: number;
}

/**
 * A→B delivery points per batch in ONE minimal query: still-active
 * DELIVERY assignments (the remaining-work statuses) with only the
 * package fields a B pin needs. Batch ids come from the already
 * scoped session list/detail, so this can never widen scope.
 * Packages sharing a shipment + point group onto one pin.
 */
async function loadDeliveryPointsByBatchId(
  batchIds: string[],
): Promise<Map<string, BatchDeliveryPoints>> {
  const map = new Map<string, BatchDeliveryPoints>();
  if (batchIds.length === 0) return map;
  const rows = await prisma.deliveryAssignment.findMany({
    where: {
      batchId: { in: batchIds },
      kind: "DELIVERY",
      status: { in: [...REMAINING_ASSIGNMENT_STATUSES] },
    },
    select: {
      batchId: true,
      status: true,
      routeSequence: true,
      createdAt: true,
      package: {
        select: {
          id: true,
          trackingId: true,
          shipmentId: true,
          deliveryLatitude: true,
          deliveryLongitude: true,
          deliveryCity: true,
          deliveryDistrict: true,
        },
      },
    },
    orderBy: [{ routeSequence: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  for (const row of rows) {
    if (!row.batchId) continue;
    const entry = map.get(row.batchId) ?? { points: [], missingCount: 0 };
    const lat =
      row.package.deliveryLatitude != null
        ? Number(row.package.deliveryLatitude)
        : null;
    const lng =
      row.package.deliveryLongitude != null
        ? Number(row.package.deliveryLongitude)
        : null;
    if (
      lat === null ||
      lng === null ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      entry.missingCount += 1;
    } else {
      const existing = entry.points.find(
        (point) =>
          point.shipmentId === row.package.shipmentId &&
          point.deliveryLat === lat &&
          point.deliveryLng === lng,
      );
      if (existing) {
        existing.packageCountAtPoint += 1;
      } else if (entry.points.length < LIVE_OPS_DELIVERY_POINT_CAP) {
        entry.points.push({
          shipmentId: row.package.shipmentId,
          trackingId: row.package.trackingId,
          packageId: row.package.id,
          deliveryLat: lat,
          deliveryLng: lng,
          recipientArea: [row.package.deliveryCity, row.package.deliveryDistrict]
            .filter(Boolean)
            .join(", "),
          assignmentStatus: row.status,
          packageCountAtPoint: 1,
        });
      }
    }
    map.set(row.batchId, entry);
  }
  return map;
}

/**
 * Every warehouse in the actor's scope with its PRIMARY-address
 * coordinates (null when unset) — the always-on map pins plus the
 * honest "location not set" list. Global actors get all warehouses;
 * scoped actors only their memberships, exactly like the session
 * scope. A requested warehouse filter never widens or narrows this.
 */
async function loadScopedWarehouses(
  scope: LiveOpsScope,
): Promise<LiveWarehousePinView[]> {
  const rows = await prisma.warehouse.findMany({
    where: "global" in scope ? {} : { id: { in: scope.warehouseIds } },
    select: {
      id: true,
      code: true,
      name: true,
      addresses: {
        where: { kind: "PRIMARY" },
        select: { latitude: true, longitude: true },
        take: 1,
      },
    },
    orderBy: { code: "asc" },
  });
  return rows.map((row) => {
    const address = row.addresses[0];
    const lat = address?.latitude != null ? Number(address.latitude) : null;
    const lng = address?.longitude != null ? Number(address.longitude) : null;
    const valid =
      lat !== null &&
      lng !== null &&
      Number.isFinite(lat) &&
      Number.isFinite(lng) &&
      lat >= -90 &&
      lat <= 90 &&
      lng >= -180 &&
      lng <= 180;
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      lat: valid ? lat : null,
      lng: valid ? lng : null,
    };
  });
}

/** Attach A→B points to an item built by toItem (batch sessions). */
function attachDeliveryPoints(
  item: LiveOperationItem,
  byBatchId: ReadonlyMap<string, BatchDeliveryPoints>,
): void {
  if (!item.deliveryBatchId || item.batchKind === "PICKUP") return;
  const entry = byBatchId.get(item.deliveryBatchId);
  item.activeDeliveries = entry?.points ?? [];
  item.deliveryLocationMissingCount = entry?.missingCount ?? 0;
}

interface StationaryPingRow extends StationaryEvidencePing {
  trackingSessionId: string;
  rn: bigint;
}

/** Stationary evidence for already-scoped sessions: newest two
 *  pings per session in ONE bounded window query (2 rows/session).
 *  Session ids come from the scoped list/detail query — this can
 *  never widen coordinate scope. */
async function loadStationaryBySessionId(
  rows: LiveSessionRow[],
  config: TrackingConfig,
): Promise<Map<string, boolean>> {
  const map = new Map<string, boolean>();
  const withSnapshot = rows.filter((row) => row.currentLocations.length > 0);
  if (withSnapshot.length === 0) return map;
  const ids = withSnapshot.map((row) => row.id);
  const pings = await prisma.$queryRaw<StationaryPingRow[]>(Prisma.sql`
    SELECT "trackingSessionId", "latitude", "longitude",
           "speedMetersPerSecond", "recordedAt", "receivedAt", rn
    FROM (
      SELECT *, ROW_NUMBER() OVER (
        PARTITION BY "trackingSessionId"
        ORDER BY "receivedAt" DESC, "sequenceId" DESC
      ) AS rn
      FROM "app"."DriverLocationPing"
      WHERE "trackingSessionId" IN (${Prisma.join(ids)})
    ) ranked
    WHERE rn <= 2
    ORDER BY "trackingSessionId", rn
  `);
  const bySession = new Map<string, StationaryEvidencePing[]>();
  for (const ping of pings) {
    const list = bySession.get(ping.trackingSessionId) ?? [];
    list.push(ping);
    bySession.set(ping.trackingSessionId, list);
  }
  for (const row of withSnapshot) {
    const evidence = bySession.get(row.id) ?? [];
    map.set(
      row.id,
      isStationary({
        latest: evidence[0] ?? null,
        previous: evidence[1] ?? null,
        snapshot: row.currentLocations[0] ?? null,
        trackingType: row.trackingType,
        config,
      }),
    );
  }
  return map;
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

export interface ListLiveOperationsQuery {
  warehouseId?: string;
  search?: string;
}

async function listLiveOperationsUncached(
  actor: ActorContext,
  query: ListLiveOperationsQuery = {},
): Promise<{
  items: LiveOperationItem[];
  total: number;
  generatedAt: string;
  latestReceivedAt: string | null;
  warehouses: LiveWarehousePinView[];
}> {
  const scope = await liveOpsScope(actor);
  const config = await loadTrackingConfig();
  const now = new Date();

  // A requested warehouse outside a scoped actor's authority yields
  // an empty board — the filter intersects scope, it never widens it.
  if (
    query.warehouseId &&
    !("global" in scope) &&
    !scope.warehouseIds.includes(query.warehouseId)
  ) {
    return {
      items: [],
      total: 0,
      generatedAt: now.toISOString(),
      latestReceivedAt: null,
      // The actor's own scoped warehouses still pin on the map.
      warehouses: await loadScopedWarehouses(scope),
    };
  }

  const conditions: Prisma.TrackingSessionWhereInput[] = [
    {
      OR: [
        { status: { in: ["ACTIVE", "PAUSED"] } },
        {
          status: "ENDED",
          endedAt: {
            gte: new Date(now.getTime() - config.recentWindowMinutes * 60_000),
          },
        },
      ],
    },
  ];
  const scopeCond = scopeCondition(scope);
  if (scopeCond) conditions.push(scopeCond);
  if (query.warehouseId) {
    conditions.push({
      OR: [
        { originWarehouseId: query.warehouseId },
        { destinationWarehouseId: query.warehouseId },
      ],
    });
  }
  // Escape LIKE metacharacters: Prisma contains/startsWith compile
  // to Postgres LIKE, which would otherwise treat % and _ in a
  // user's search as wildcards (Phase 5 review P5-S1). The escaped
  // term matches literally; scope composition is unaffected either
  // way (the OR below stays inside one AND-ed condition).
  const search = query.search
    ?.trim()
    .replace(/\\/g, "\\\\")
    .replace(/%/g, "\\%")
    .replace(/_/g, "\\_");
  if (search) {
    // Search is ONE additional AND-ed condition: it narrows the
    // already-scoped, status-windowed, warehouse-filtered set and
    // can never widen scope. The OR lives inside this single
    // condition only.
    conditions.push({
      OR: [
        {
          driver: {
            user: { fullName: { contains: search, mode: "insensitive" } },
          },
        },
        { trip: { tripNumber: { contains: search, mode: "insensitive" } } },
        {
          trip: {
            transfer: {
              transferNumber: { contains: search, mode: "insensitive" },
            },
          },
        },
        { deliveryBatchId: { startsWith: search } },
        {
          trip: {
            transfer: {
              items: {
                some: {
                  package: {
                    trackingId: { contains: search, mode: "insensitive" },
                  },
                },
              },
            },
          },
        },
        {
          deliveryBatch: {
            assignments: {
              some: {
                package: {
                  trackingId: { contains: search, mode: "insensitive" },
                },
              },
            },
          },
        },
      ],
    });
  }

  const rows = await prisma.trackingSession.findMany({
    where: { AND: conditions },
    include: liveSessionInclude,
  });

  const batchIds = rows
    .map((row) => row.deliveryBatchId)
    .filter((id): id is string => id !== null);
  const [
    codByBatchId,
    batchCounts,
    stationaryBySessionId,
    deliveryPointsByBatchId,
    warehouses,
  ] = await Promise.all([
    loadCodByBatchId(actor, batchIds),
    loadBatchCounts(batchIds),
    loadStationaryBySessionId(rows, config),
    loadDeliveryPointsByBatchId(batchIds),
    loadScopedWarehouses(scope),
  ]);

  // Order: live sessions first (ACTIVE, then PAUSED) by the freshest
  // snapshot first (no snapshot sorts last), then recent ENDED by
  // endedAt desc. lastReceivedAt lives on the snapshot, not the
  // session, so the ordering is applied here rather than in SQL.
  const statusRank = (status: string): number =>
    status === "ACTIVE" ? 0 : status === "PAUSED" ? 1 : 2;
  const decorated = rows.map((row) => ({
    item: toItem(row, now, config, codByBatchId, batchCounts, stationaryBySessionId),
    rank: statusRank(row.status),
    lastReceivedAt: row.currentLocations[0]?.lastReceivedAt ?? null,
    endedAt: row.endedAt,
  }));
  decorated.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.rank === 2) {
      return (b.endedAt?.getTime() ?? 0) - (a.endedAt?.getTime() ?? 0);
    }
    if (a.lastReceivedAt && b.lastReceivedAt) {
      return b.lastReceivedAt.getTime() - a.lastReceivedAt.getTime();
    }
    if (a.lastReceivedAt) return -1;
    if (b.lastReceivedAt) return 1;
    return 0;
  });

  const items = decorated.map((d) => {
    attachDeliveryPoints(d.item, deliveryPointsByBatchId);
    return d.item;
  });
  let latestReceivedAt: Date | null = null;
  for (const d of decorated) {
    if (
      d.lastReceivedAt &&
      (latestReceivedAt === null || d.lastReceivedAt > latestReceivedAt)
    ) {
      latestReceivedAt = d.lastReceivedAt;
    }
  }
  return {
    items,
    total: items.length,
    generatedAt: now.toISOString(),
    latestReceivedAt: latestReceivedAt
      ? latestReceivedAt.toISOString()
      : null,
    warehouses,
  };
}

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

export async function getLiveOperationDetail(
  actor: ActorContext,
  trackingSessionId: string,
  page?: { packageLimit?: number; packageOffset?: number },
): Promise<LiveOperationDetail> {
  const scope = await liveOpsScope(actor);
  const config = await loadTrackingConfig();
  const now = new Date();

  const row = await prisma.trackingSession.findUnique({
    where: { id: trackingSessionId },
    include: liveSessionInclude,
  });
  if (!row) throw new NotFoundError("Tracking session not found");

  if (!inScope(scope, row.originWarehouseId, row.destinationWarehouseId)) {
    await auditAccessDenied(actor, "LiveOperation", {
      entityId: row.id,
      reason: "live_operation_out_of_scope",
    });
    throw new AuthorizationError(
      "This live operation is outside your assigned scope",
    );
  }

  const [codByBatchId, batchCounts, stationaryBySessionId, deliveryPointsByBatchId] =
    await Promise.all([
      row.deliveryBatchId
        ? loadCodByBatchId(actor, [row.deliveryBatchId])
        : Promise.resolve(null),
      loadBatchCounts(row.deliveryBatchId ? [row.deliveryBatchId] : []),
      loadStationaryBySessionId([row], config),
      loadDeliveryPointsByBatchId(row.deliveryBatchId ? [row.deliveryBatchId] : []),
    ]);
  const item = toItem(
    row,
    now,
    config,
    codByBatchId,
    batchCounts,
    stationaryBySessionId,
  );
  attachDeliveryPoints(item, deliveryPointsByBatchId);

  // Packages: ONE bounded page (default 100, max 500), tracking ids
  // + statuses ONLY (see the privacy rule in the module header) —
  // no recipient data, no per-package COD. Total rides alongside
  // so truncation is explicit, never silent.
  const { limit, offset } = clampPackagePage(page);
  let packages: LiveOperationPackageView[] = [];
  let packagesTotal = 0;
  if (row.trip) {
    const [total, items] = await Promise.all([
      prisma.transferItem.count({ where: { transferId: row.trip.transferId } }),
      prisma.transferItem.findMany({
        where: { transferId: row.trip.transferId },
        include: {
          package: { select: { trackingId: true, operationalStatus: true } },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: limit,
        skip: offset,
      }),
    ]);
    packagesTotal = total;
    packages = items.map((transferItem) => ({
      packageId: transferItem.packageId,
      trackingId: transferItem.package.trackingId,
      packageStatus: transferItem.package.operationalStatus,
      itemStatus: transferItem.itemStatus,
    }));
  } else if (row.deliveryBatch) {
    const [total, assignments] = await Promise.all([
      prisma.deliveryAssignment.count({
        where: { batchId: row.deliveryBatch.id },
      }),
      prisma.deliveryAssignment.findMany({
        where: { batchId: row.deliveryBatch.id },
        include: {
          package: { select: { trackingId: true, operationalStatus: true } },
        },
        orderBy: [{ routeSequence: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        take: limit,
        skip: offset,
      }),
    ]);
    packagesTotal = total;
    packages = assignments.map((assignment) => ({
      packageId: assignment.packageId,
      trackingId: assignment.package.trackingId,
      packageStatus: assignment.package.operationalStatus,
      assignmentStatus: assignment.status,
    }));
  }

  return {
    ...item,
    packages,
    packagesTotal,
    packagesLimit: limit,
    packagesOffset: offset,
    packagesTruncated: offset + packages.length < packagesTotal,
  };
}

/** 10s board snapshot cache — see list-cache.ts. */
export async function listLiveOperations(
  ...args: Parameters<typeof listLiveOperationsUncached>
): ReturnType<typeof listLiveOperationsUncached> {
  return cachedLiveOps(args[0], args[1] ?? {}, () => listLiveOperationsUncached(...args));
}
