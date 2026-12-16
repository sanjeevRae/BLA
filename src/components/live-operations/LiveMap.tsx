"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import L from "leaflet";
import { Circle, MapContainer, Marker, Polyline, TileLayer, useMap } from "react-leaflet";

import "leaflet/dist/leaflet.css";
import "./live-map.css";

import { DEFAULT_MAP_ZOOM, NEPAL_CENTRE, OSM_ATTRIBUTION, OSM_TILE_URL } from "@/lib/maps/config";
import { googleMapsDirectionsUrl, isValidLatLng } from "@/lib/maps/coordinates";
import type {
  LiveDeliveryPoint,
  LiveOperationItem,
  LiveWarehousePin,
  WarehouseCoordsMap,
} from "@/components/live-operations/types";

/**
 * Live Operations map island (V2 Phase 5) — loaded by the board via
 * next/dynamic with ssr:false (Leaflet needs the DOM).
 *
 * No-remount contract: the MapContainer is rendered ONCE with
 * constant centre/zoom props and is never keyed by data. Polling
 * updates re-render the keyed Marker children and a MapController
 * effect syncs the view imperatively — the map instance, its zoom
 * and the user's pan survive every refresh.
 *
 * Honesty rules: a movement with location=null gets NO marker (the
 * list says "Waiting for first location"); freshness drives pin
 * colour/opacity so a stale fix never looks live.
 *
 * A→B (Team H): warehouse pins are ALWAYS on the map (scoped per
 * role by the server; warehouses without coordinates are listed by
 * the board as "location not set", never pinned). Selecting a rider
 * turns their pin into the blue A pin and draws a dashed straight
 * line to each visible red B pin (client delivery point). The line
 * is labelled "straight line, not a road route" and each B carries
 * a free "Open in Google Maps" directions link. No OSRM/routing
 * engine is called (public OSRM fair-use forbids production use) —
 * see src/lib/maps/coordinates.ts. No ETAs, no interpolated
 * positions.
 */

const TYPE_LETTER: Record<LiveOperationItem["trackingType"], string> = {
  LINEHAUL: "L",
  PICKUP: "P",
  DELIVERY: "D",
};

function pinIcon(item: LiveOperationItem, selected: boolean): L.DivIcon {
  const freshnessClass = `bla-pin-${item.freshnessState.toLowerCase()}`;
  const lowAccuracy =
    item.location !== null &&
    (item.location.lowAccuracy ?? item.location.accuracyMeters > 1_000);
  if (selected) {
    // The blue A pin: rider's current position. Freshness still
    // fades it (stale/offline) so an old fix never looks live.
    return L.divIcon({
      className: "bla-pin-wrap",
      html: `<span class="bla-ab-pin bla-pin-a ${freshnessClass}${lowAccuracy ? " bla-pin-low-accuracy" : ""}"><span class="bla-pin-letter">A</span></span>`,
      iconSize: [32, 40],
      iconAnchor: [16, 38],
    });
  }
  const typeClass = `bla-pin-${item.trackingType.toLowerCase()}`;
  return L.divIcon({
    className: "bla-pin-wrap",
    html: `<span class="bla-pin ${typeClass} ${freshnessClass}${lowAccuracy ? " bla-pin-low-accuracy" : ""}"><span class="bla-pin-letter">${TYPE_LETTER[item.trackingType]}</span></span>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
  });
}

/** The red B pin: one client delivery point. Numbered when the
 *  rider has several active deliveries (B1, B2, …). */
function deliveryPinIcon(index: number, total: number): L.DivIcon {
  const label = total > 1 ? `B${index + 1}` : "B";
  return L.divIcon({
    className: "bla-pin-wrap",
    html: `<span class="bla-ab-pin bla-pin-b"><span class="bla-pin-letter">${label}</span></span>`,
    iconSize: [32, 40],
    iconAnchor: [16, 38],
  });
}

/** Leaflet assigns divIcon html via innerHTML, so any text that
 *  reaches it must be escaped at the sink (Phase 5 review P5-S3 —
 *  warehouse codes are pattern-validated at creation, but the sink
 *  does not rely on that). */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Distinct warehouse icon: building glyph + code, name beside it.
 *  Both texts are escaped at the innerHTML sink. */
function warehouseIcon(coords: { code: string; name: string }): L.DivIcon {
  const glyph =
    '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><path d="M3 21V9l9-5 9 5v12"/><path d="M3 21h18"/><path d="M9 21v-6h6v6"/></svg>';
  return L.divIcon({
    className: "bla-wh-wrap",
    html: `<span class="bla-wh" title="${escapeHtml(coords.code)} — ${escapeHtml(coords.name)}">${glyph}<span class="bla-wh-code">${escapeHtml(coords.code)}</span><span class="bla-wh-name">${escapeHtml(coords.name)}</span></span>`,
    iconSize: [120, 24],
    iconAnchor: [60, 12],
  });
}

function fitToPoints(map: L.Map, points: [number, number][]) {
  if (points.length === 0) return;
  if (points.length === 1) {
    map.setView(points[0], Math.max(map.getZoom(), 11));
    return;
  }
  map.fitBounds(L.latLngBounds(points.map(([lat, lng]) => L.latLng(lat, lng))), {
    padding: [40, 40],
  });
}

/** Registers the map instance for the control buttons and fits the
 *  view to the active drivers whenever the SET of located movements
 *  changes (initial load, a driver appears/disappears) — not on
 *  every position update, so a user's pan is not yanked away by
 *  polling. */
function MapController({
  items,
  warehousePoints,
  selectionPoints,
  selectionSignature,
  mapRef,
}: {
  items: LiveOperationItem[];
  warehousePoints: [number, number][];
  /** A + visible B points for the selected rider (fit on select). */
  selectionPoints: [number, number][];
  selectionSignature: string;
  mapRef: React.MutableRefObject<L.Map | null>;
}) {
  const map = useMap();
  useEffect(() => {
    mapRef.current = map;
  }, [map, mapRef]);

  const locatedSignature = items
    .filter((item) => item.location !== null)
    .map((item) => item.trackingSessionId)
    .sort()
    .join(",");
  const warehouseSignature = warehousePoints
    .map(([lat, lng]) => `${lat},${lng}`)
    .sort()
    .join(";");
  const prevSignatureRef = useRef<string | null>(null);
  useEffect(() => {
    const signature = `${locatedSignature}|${warehouseSignature}`;
    if (!locatedSignature && !warehouseSignature) return;
    if (signature === prevSignatureRef.current) return;
    prevSignatureRef.current = signature;
    const points: [number, number][] = [
      ...items
        .filter((item) => item.location !== null)
        .map(
          (item) =>
            [item.location!.latitude, item.location!.longitude] as [number, number],
        ),
      ...warehousePoints,
    ];
    fitToPoints(map, points);
    // items identity changes each poll; the signature is the trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locatedSignature, warehouseSignature, map]);

  // Selecting a rider/order fits A + its visible B pins. The
  // signature carries ids only (not A's moving coordinates), so
  // polling never yanks the user's pan.
  const prevSelectionRef = useRef<string>("");
  useEffect(() => {
    if (!selectionSignature || selectionSignature === prevSelectionRef.current) return;
    prevSelectionRef.current = selectionSignature;
    if (selectionPoints.length > 0) fitToPoints(map, selectionPoints);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionSignature, map]);

  return null;
}

/**
 * Tile-layer load state (V3 Step 10, external-critique fix A1): the
 * map must never present as an unexplained grey void. While the
 * first tile batch is in flight a subtle "Loading map…" chip shows;
 * if a batch completes with every tile failed (offline, tile CDN
 * unreachable), a labelled panel says so and points at the driver
 * list beside the map. Partial failures keep the map "ready" — some
 * tiles rendering is a usable map. The overlay is pointer-events-
 * none so pan/zoom keep working underneath it, and it hides itself
 * as soon as a batch loads tiles again. Presentation only: the tile
 * provider, markers and data flow are untouched.
 */
type TileLoadState = "loading" | "ready" | "error";

export interface LiveMapProps {
  items: LiveOperationItem[];
  selectedId: string | null;
  onSelect: (trackingSessionId: string) => void;
  warehouseCoords: WarehouseCoordsMap;
  /**
   * Scoped warehouses from the live-ops API payload (always-on pins).
   * When provided, these win over `warehouseCoords`; entries with
   * null lat/lng get no pin (the board lists them as not set).
   */
  warehouses?: LiveWarehousePin[];
  /** The board's current warehouse filter ("" / null = all). */
  selectedWarehouseId: string | null;
  onShowAllAuthorized: () => void;
  heightClassName?: string;
  /**
   * Render the marker legend under the map (V3 Step 9, DS §7.11).
   * Optional and OFF by default so compact embeds (the dashboard
   * LiveOpsPreview) render exactly as before; the full Live
   * Operations board opts in.
   */
  showLegend?: boolean;
}

export function LiveMap({
  items,
  selectedId,
  onSelect,
  warehouseCoords,
  warehouses,
  selectedWarehouseId,
  onShowAllAuthorized,
  heightClassName = "h-[420px]",
  showLegend = false,
}: LiveMapProps) {
  const mapRef = useRef<L.Map | null>(null);
  const [tileState, setTileState] = useState<TileLoadState>("loading");
  const [tileSettled, setTileSettled] = useState(false);
  const tileCountsRef = useRef({ loaded: 0, errored: 0 });
  const selected = items.find((item) => item.trackingSessionId === selectedId) ?? null;
  const located = items.filter((item) => item.location !== null);

  // Always-on warehouse pins: API payload when present, else the
  // server-resolved coords map (preview embeds). Only valid
  // coordinates pin — unset warehouses are listed by the board.
  const warehousePins = useMemo(() => {
    if (warehouses) {
      return warehouses
        .filter((w) => isValidLatLng(w.lat, w.lng))
        .map((w) => ({
          id: w.id,
          code: w.code,
          name: w.name,
          latitude: w.lat as number,
          longitude: w.lng as number,
        }));
    }
    return Object.entries(warehouseCoords)
      .filter(([, coords]) => isValidLatLng(coords.latitude, coords.longitude))
      .map(([id, coords]) => ({ id, ...coords }));
  }, [warehouses, warehouseCoords]);
  const warehousePinIds = useMemo(
    () => new Set(warehousePins.map((pin) => pin.id)),
    [warehousePins],
  );

  const selectedOriginCoords = selected ? warehouseCoords[selected.origin.warehouseId] : undefined;
  const selectedDestinationCoords = selected?.destination
    ? warehouseCoords[selected.destination.warehouseId]
    : undefined;
  const myWarehousePin = selectedWarehouseId
    ? warehousePins.find((pin) => pin.id === selectedWarehouseId)
    : undefined;
  const myWarehouseCoords = selectedWarehouseId
    ? (myWarehousePin ?? warehouseCoords[selectedWarehouseId])
    : undefined;

  // A→B: the selected rider's active delivery points (B pins),
  // each toggleable; all shown by default, reset on selection change.
  const selectedDeliveries: LiveDeliveryPoint[] = useMemo(
    () =>
      (selected?.activeDeliveries ?? []).filter((point) =>
        isValidLatLng(point.deliveryLat, point.deliveryLng),
      ),
    [selected],
  );
  const [hiddenDeliveryIds, setHiddenDeliveryIds] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const prevSelectedIdRef = useRef<string | null>(selectedId);
  useEffect(() => {
    if (prevSelectedIdRef.current === selectedId) return;
    prevSelectedIdRef.current = selectedId;
    setHiddenDeliveryIds(new Set());
  }, [selectedId]);
  const visibleDeliveries = selectedDeliveries.filter(
    (point) => !hiddenDeliveryIds.has(point.packageId),
  );
  const allDeliveriesVisible =
    selectedDeliveries.length > 0 && visibleDeliveries.length === selectedDeliveries.length;
  const missingDeliveryCount = selected?.deliveryLocationMissingCount ?? 0;

  const selectionPoints: [number, number][] = [
    ...(selected?.location
      ? [[selected.location.latitude, selected.location.longitude] as [number, number]]
      : []),
    ...visibleDeliveries.map(
      (point) => [point.deliveryLat, point.deliveryLng] as [number, number],
    ),
  ];
  const selectionSignature = selected
    ? `${selected.trackingSessionId}:${visibleDeliveries.map((p) => p.packageId).join(",")}`
    : "";

  function handleFitDrivers() {
    const map = mapRef.current;
    if (!map) return;
    fitToPoints(map, [
      ...located.map(
        (item) => [item.location!.latitude, item.location!.longitude] as [number, number],
      ),
      ...warehousePins.map(
        (pin) => [pin.latitude, pin.longitude] as [number, number],
      ),
    ]);
  }

  function handleFitSelection() {
    const map = mapRef.current;
    if (!map) return;
    fitToPoints(map, selectionPoints);
  }

  function handleMyWarehouse() {
    const map = mapRef.current;
    if (!map) return;
    if (myWarehouseCoords) {
      map.setView([myWarehouseCoords.latitude, myWarehouseCoords.longitude], 12);
      return;
    }
    // Coordinates unknown for that warehouse: fall back to fitting
    // its movements (the board's list is already warehouse-filtered).
    handleFitDrivers();
  }

  function handleShowAll() {
    onShowAllAuthorized();
    handleFitDrivers();
  }

  const controlButtonClass =
    "rounded-md border border-border bg-card px-3 py-2 text-[12px] font-semibold text-ink disabled:opacity-60";

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        <button type="button" className={controlButtonClass} onClick={handleFitDrivers}>
          Fit active drivers
        </button>
        {selectedWarehouseId ? (
          <button type="button" className={controlButtonClass} onClick={handleMyWarehouse}>
            My warehouse
          </button>
        ) : null}
        <button type="button" className={controlButtonClass} onClick={handleShowAll}>
          Show all authorized
        </button>
        {selected && visibleDeliveries.length > 0 ? (
          <button type="button" className={controlButtonClass} onClick={handleFitSelection}>
            Fit A→B
          </button>
        ) : null}
      </div>
      <div
        className={`relative ${heightClassName} w-full overflow-hidden rounded-lg border border-border`}
      >
        <MapContainer
          center={[NEPAL_CENTRE[0], NEPAL_CENTRE[1]]}
          zoom={DEFAULT_MAP_ZOOM}
          style={{ height: "100%", width: "100%" }}
        >
          <TileLayer
            url={OSM_TILE_URL}
            attribution={OSM_ATTRIBUTION}
            eventHandlers={{
              loading: () => {
                tileCountsRef.current = { loaded: 0, errored: 0 };
                setTileState("loading");
              },
              tileload: () => {
                tileCountsRef.current.loaded += 1;
              },
              tileerror: () => {
                tileCountsRef.current.errored += 1;
              },
              load: () => {
                const { loaded, errored } = tileCountsRef.current;
                setTileSettled(true);
                setTileState(loaded > 0 || errored === 0 ? "ready" : "error");
              },
            }}
          />
          <MapController
            items={items}
            warehousePoints={warehousePins.map(
              (pin) => [pin.latitude, pin.longitude] as [number, number],
            )}
            selectionPoints={selectionPoints}
            selectionSignature={selectionSignature}
            mapRef={mapRef}
          />
          {/* Warehouse pins: always on, scoped per role by the server. */}
          {warehousePins.map((pin) => (
            <Marker
              key={`wh-${pin.id}`}
              position={[pin.latitude, pin.longitude]}
              icon={warehouseIcon(pin)}
              title={`${pin.code} — ${pin.name} (warehouse)`}
            />
          ))}
          {/* Selected movement's origin/destination warehouse when it
              is not already an always-on pin (e.g. out-of-scope
              destination resolved only in the coords map). */}
          {selected?.location &&
          selectedOriginCoords &&
          !warehousePinIds.has(selected.origin.warehouseId) ? (
            <Marker
              position={[selectedOriginCoords.latitude, selectedOriginCoords.longitude]}
              icon={warehouseIcon(selectedOriginCoords)}
              title={`${selectedOriginCoords.code} — ${selectedOriginCoords.name} (warehouse)`}
            />
          ) : null}
          {selected?.location &&
          selectedDestinationCoords &&
          selected.destination &&
          !warehousePinIds.has(selected.destination.warehouseId) ? (
            <Marker
              position={[
                selectedDestinationCoords.latitude,
                selectedDestinationCoords.longitude,
              ]}
              icon={warehouseIcon(selectedDestinationCoords)}
              title={`${selectedDestinationCoords.code} — ${selectedDestinationCoords.name} (warehouse)`}
            />
          ) : null}
          {located.map((item) => (
            <Marker
              key={item.trackingSessionId}
              position={[item.location!.latitude, item.location!.longitude]}
              icon={pinIcon(item, item.trackingSessionId === selectedId)}
              title={
                item.trackingSessionId === selectedId
                  ? `A — ${item.driverName} (rider)`
                  : item.driverName
              }
              eventHandlers={{ click: () => onSelect(item.trackingSessionId) }}
            />
          ))}
          {/* B pins + dashed A→B straight lines for visible deliveries. */}
          {visibleDeliveries.map((point, index) => (
            <Marker
              key={`b-${point.packageId}`}
              position={[point.deliveryLat, point.deliveryLng]}
              icon={deliveryPinIcon(index, visibleDeliveries.length)}
              title={`B — ${point.trackingId}${point.recipientArea ? ` · ${point.recipientArea}` : ""} (client delivery point)`}
            />
          ))}
          {selected?.location
            ? visibleDeliveries.map((point) => (
                <Polyline
                  key={`ab-${point.packageId}`}
                  positions={[
                    [selected.location!.latitude, selected.location!.longitude],
                    [point.deliveryLat, point.deliveryLng],
                  ]}
                  pathOptions={{ className: "bla-connector-ab" }}
                />
              ))
            : null}
          {selected?.location ? (
            <Circle
              center={[selected.location.latitude, selected.location.longitude]}
              radius={selected.location.accuracyMeters}
              pathOptions={{ className: "bla-accuracy" }}
            />
          ) : null}
          {/* Line-haul: dashed straight line to destination warehouse. */}
          {selected?.location && selectedDestinationCoords && visibleDeliveries.length === 0 ? (
            <Polyline
              positions={[
                [selected.location.latitude, selected.location.longitude],
                [selectedDestinationCoords.latitude, selectedDestinationCoords.longitude],
              ]}
              pathOptions={{ className: "bla-connector" }}
            />
          ) : null}
        </MapContainer>
        {tileState === "error" ? (
          <div className="pointer-events-none absolute inset-0 z-[1100] flex items-center justify-center p-4">
            <p
              role="status"
              className="max-w-sm rounded-lg border border-border bg-card px-4 py-3 text-center text-[13px] font-medium text-ink shadow-pop"
            >
              Map tiles could not be loaded — check your connection. Driver positions are
              listed beside the map.
            </p>
          </div>
        ) : tileState === "loading" && !tileSettled ? (
          <div className="pointer-events-none absolute inset-0 z-[1100] flex items-center justify-center p-4">
            <p
              role="status"
              className="rounded-full border border-border bg-card px-3 py-1.5 text-[12.5px] font-medium text-ink-2 shadow-pop"
            >
              Loading map…
            </p>
          </div>
        ) : null}
      </div>
      <p className="text-[12px] text-ink-2">
        Pins show each driver&apos;s last reported position — the age of every position is
        shown in the list, and a faded pin is not a live position.
      </p>
      {selected &&
      (selectedDeliveries.length > 0 || missingDeliveryCount > 0) ? (
        <div
          aria-label="Rider to client delivery points"
          className="flex flex-col gap-2 rounded-lg border border-border bg-card px-3 py-2.5"
        >
          <p className="text-[12px] font-semibold text-ink">
            A — {selected.driverName} (rider) → B — client delivery point
            {selectedDeliveries.length > 1 ? "s" : ""}
          </p>
          <p className="text-[12px] text-ink-2">
            Dashed line is a straight line, not a road route. Use Open in Google Maps for
            road directions.
          </p>
          {!selected.location ? (
            <p className="text-[12px] text-ink-2">
              Waiting for first location — the A pin and dashed line appear when the rider
              reports a position.
            </p>
          ) : null}
          {selectedDeliveries.length > 1 ? (
            <label className="inline-flex items-center gap-2 text-[12px] font-medium text-ink">
              <input
                type="checkbox"
                checked={allDeliveriesVisible}
                onChange={(event) =>
                  setHiddenDeliveryIds(
                    event.target.checked
                      ? new Set()
                      : new Set(selectedDeliveries.map((point) => point.packageId)),
                  )
                }
              />
              Show all delivery points ({selectedDeliveries.length})
            </label>
          ) : null}
          <ul className="flex flex-col gap-1.5">
            {selectedDeliveries.map((point, index) => {
              const visible = !hiddenDeliveryIds.has(point.packageId);
              return (
                <li
                  key={point.packageId}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-2"
                >
                  <label className="inline-flex items-center gap-2 font-medium text-ink">
                    <input
                      type="checkbox"
                      checked={visible}
                      aria-label={`Show delivery point ${point.trackingId}`}
                      onChange={(event) =>
                        setHiddenDeliveryIds((current) => {
                          const next = new Set(current);
                          if (event.target.checked) next.delete(point.packageId);
                          else next.add(point.packageId);
                          return next;
                        })
                      }
                    />
                    <span aria-hidden="true" className="bla-ab-pin bla-pin-b bla-ab-pin-sm">
                      <span className="bla-pin-letter">
                        {selectedDeliveries.length > 1 ? `B${index + 1}` : "B"}
                      </span>
                    </span>
                    {point.trackingId}
                  </label>
                  {point.recipientArea ? <span>{point.recipientArea}</span> : null}
                  {(point.packageCountAtPoint ?? 1) > 1 ? (
                    <span>{point.packageCountAtPoint} packages at this point</span>
                  ) : null}
                  <a
                    href={googleMapsDirectionsUrl(
                      { latitude: point.deliveryLat, longitude: point.deliveryLng },
                      selected.location
                        ? {
                            latitude: selected.location.latitude,
                            longitude: selected.location.longitude,
                          }
                        : null,
                    )}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-semibold text-primary"
                  >
                    Open in Google Maps
                  </a>
                </li>
              );
            })}
          </ul>
          {missingDeliveryCount > 0 ? (
            <p className="text-[12px] font-medium text-warning">
              Delivery location not set for {missingDeliveryCount} active{" "}
              {missingDeliveryCount === 1 ? "delivery" : "deliveries"} — no B pin is shown
              for {missingDeliveryCount === 1 ? "it" : "them"}. Set the pin on the booking
              to show it here.
            </p>
          ) : null}
        </div>
      ) : selected &&
        selected.trackingType === "DELIVERY" &&
        selected.activeDeliveries !== undefined &&
        (selected.remainingCount ?? 0) > 0 ? (
        <p className="text-[12px] text-ink-2">
          Delivery location not set — this rider&apos;s active deliveries have no delivery
          pin yet, so no B pin is shown.
        </p>
      ) : null}
      {showLegend ? (
        <div
          aria-label="Map legend"
          className="flex flex-col gap-2 rounded-lg border border-border bg-card px-3 py-2.5"
        >
          <p className="text-[12px] font-semibold text-ink">Map legend</p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <span className="inline-flex items-center gap-1.5 text-[12px] text-ink-2">
              <span aria-hidden="true" className="bla-ab-pin bla-pin-a bla-ab-pin-sm">
                <span className="bla-pin-letter">A</span>
              </span>
              A — Rider (selected, current position)
            </span>
            <span className="inline-flex items-center gap-1.5 text-[12px] text-ink-2">
              <span aria-hidden="true" className="bla-ab-pin bla-pin-b bla-ab-pin-sm">
                <span className="bla-pin-letter">B</span>
              </span>
              B — Client delivery point
            </span>
            <span className="inline-flex items-center gap-1.5 text-[12px] text-ink-2">
              <span aria-hidden="true" className="bla-wh">
                <span className="bla-wh-code">WH</span>
              </span>
              Warehouse (code + name on the chip, always shown)
            </span>
            <span className="inline-flex items-center gap-1.5 text-[12px] text-ink-2">
              <span aria-hidden="true" className="bla-legend-dashed" />
              Dashed line — straight line, not a road route
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <span className="inline-flex items-center gap-1.5 text-[12px] text-ink-2">
              <span aria-hidden="true" className="bla-pin bla-pin-linehaul bla-pin-fresh">
                <span className="bla-pin-letter">L</span>
              </span>
              L — Warehouse transfer
            </span>
            <span className="inline-flex items-center gap-1.5 text-[12px] text-ink-2">
              <span aria-hidden="true" className="bla-pin bla-pin-pickup bla-pin-fresh">
                <span className="bla-pin-letter">P</span>
              </span>
              P — Pickup
            </span>
            <span className="inline-flex items-center gap-1.5 text-[12px] text-ink-2">
              <span aria-hidden="true" className="bla-pin bla-pin-delivery bla-pin-fresh">
                <span className="bla-pin-letter">D</span>
              </span>
              D — Delivery
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <span className="inline-flex items-center gap-1.5 text-[12px] text-ink-2">
              <span aria-hidden="true" className="bla-pin bla-pin-pickup bla-pin-fresh">
                <span className="bla-pin-letter">•</span>
              </span>
              Fresh — position recently updated
            </span>
            <span className="inline-flex items-center gap-1.5 text-[12px] text-ink-2">
              <span aria-hidden="true" className="bla-pin bla-pin-pickup bla-pin-delayed">
                <span className="bla-pin-letter">•</span>
              </span>
              Delayed — position update is overdue
            </span>
            <span className="inline-flex items-center gap-1.5 text-[12px] text-ink-2">
              <span aria-hidden="true" className="bla-pin bla-pin-pickup bla-pin-stale">
                <span className="bla-pin-letter">•</span>
              </span>
              Stale — old position, faded pin
            </span>
            <span className="inline-flex items-center gap-1.5 text-[12px] text-ink-2">
              <span aria-hidden="true" className="bla-pin bla-pin-pickup bla-pin-offline">
                <span className="bla-pin-letter">•</span>
              </span>
              Offline — no recent update; faded pin is not a live position
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default LiveMap;
