/**
 * Client-side view types for the Live Operations board (V2 Phase 5).
 * These mirror the GET /api/live-operations payload exactly — see
 * docs/live-gps-tracking.md §3. `codCollectedPaisa` is OPTIONAL by
 * design: the server omits the key entirely unless the actor may
 * read COD, so the UI must treat absence as "do not mention COD",
 * never as zero.
 */

export type FreshnessState = "FRESH" | "DELAYED" | "STALE" | "OFFLINE";
export type TrackingType = "LINEHAUL" | "PICKUP" | "DELIVERY";

export interface LiveWarehouseRef {
  warehouseId: string;
  code: string;
  name: string;
}

export interface LiveLocation {
  latitude: number;
  longitude: number;
  accuracyMeters: number;
  /** LOW when accuracy is worse than 1 km — a rough area, not a point. */
  accuracyState?: "OK" | "LOW";
  lowAccuracy?: boolean;
  lastRecordedAt: string;
  lastReceivedAt: string;
  positionAgeSeconds?: number | null;
  stationary?: boolean;
}

/** Honest accuracy label: metres under 1 km, km above — never
 *  understates the radius. Low accuracy is named, not hidden. */
export function formatAccuracy(accuracyMeters: number): string {
  if (!Number.isFinite(accuracyMeters) || accuracyMeters <= 0) return "accuracy unknown";
  const radius =
    accuracyMeters < 1_000
      ? `±${Math.round(accuracyMeters)} m`
      : `±${(accuracyMeters / 1_000).toFixed(1)} km`;
  return accuracyMeters > 1_000 ? `low accuracy ${radius}` : `accuracy ${radius}`;
}

export function isLowAccuracyLocation(
  location: LiveLocation | null,
): boolean {
  if (!location) return false;
  return location.lowAccuracy ?? location.accuracyMeters > 1_000;
}

export interface LiveOperationItem {
  trackingSessionId: string;
  driverId: string;
  driverName: string;
  trackingType: TrackingType;
  sessionStatus: string;
  tripId: string | null;
  tripNumber: string | null;
  transferId: string | null;
  deliveryBatchId: string | null;
  batchKind: string | null;
  batchDate: string | null;
  origin: LiveWarehouseRef;
  destination: LiveWarehouseRef | null;
  vehicleRegistration: string | null;
  packageCount: number;
  deliveredCount: number | null;
  remainingCount: number | null;
  codCollectedPaisa?: string;
  location: LiveLocation | null;
  freshnessState: FreshnessState;
  /**
   * A→B delivery points (Team H): this rider's still-active DELIVERY
   * assignments whose package carries delivery coordinates — the red
   * B pins. Only present for live-operations actors (the same roles
   * already allowed driver coordinates); customer/vendor tracking
   * never receives coordinates. Area only (city, district) — no
   * recipient name, phone or street address.
   */
  activeDeliveries?: LiveDeliveryPoint[];
  /** Active deliveries whose package has NO delivery coordinates —
   *  shown honestly as "delivery location not set", never pinned. */
  deliveryLocationMissingCount?: number;
}

/** One client delivery point (B) for the selected rider (A). */
export interface LiveDeliveryPoint {
  shipmentId: string;
  trackingId: string;
  packageId: string;
  deliveryLat: number;
  deliveryLng: number;
  /** City, district only — never the street address. */
  recipientArea: string;
  assignmentStatus: string;
  /** Packages grouped onto this pin (same shipment + point). */
  packageCountAtPoint?: number;
}

/**
 * One warehouse in the actor's scope, always present on the board
 * payload. `lat`/`lng` are null when the warehouse's PRIMARY address
 * has no coordinates — the board lists those as "location not set"
 * instead of inventing a pin.
 */
export interface LiveWarehousePin {
  id: string;
  code: string;
  name: string;
  lat: number | null;
  lng: number | null;
}

export interface LiveOperationPackage {
  packageId: string;
  trackingId: string;
  packageStatus: string;
  itemStatus?: string;
  assignmentStatus?: string;
}

export interface LiveOperationDetail extends LiveOperationItem {
  packages: LiveOperationPackage[];
  packagesTotal?: number;
  packagesLimit?: number;
  packagesOffset?: number;
  packagesTruncated?: boolean;
}

export interface LiveOperationsListResponse {
  items: LiveOperationItem[];
  total: number;
  generatedAt: string;
  latestReceivedAt: string | null;
  /** Every warehouse in the actor's scope (pins + not-set list). */
  warehouses?: LiveWarehousePin[];
}

export interface WarehouseOption {
  id: string;
  code: string;
  name: string;
}

/** Coordinates for one warehouse, resolved server-side from its
 *  PRIMARY WarehouseAddress (the Warehouse model itself carries no
 *  coordinates). Warehouses without a geocoded primary address are
 *  simply absent from this map — never guessed. */
export interface WarehouseCoords {
  latitude: number;
  longitude: number;
  code: string;
  name: string;
}

export type WarehouseCoordsMap = Record<string, WarehouseCoords>;
