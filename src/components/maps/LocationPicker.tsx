"use client";

import { useEffect, useRef, useState } from "react";
import L from "leaflet";
import { MapContainer, Marker, TileLayer, useMap, useMapEvents } from "react-leaflet";

import "leaflet/dist/leaflet.css";
import "@/components/live-operations/live-map.css";

import { DEFAULT_MAP_ZOOM, NEPAL_CENTRE, OSM_ATTRIBUTION, OSM_TILE_URL } from "@/lib/maps/config";
import {
  formatLatLng,
  isValidLatLng,
  roundCoordinate,
  type LatLng,
} from "@/lib/maps/coordinates";

/**
 * Shared map location picker (Team H) — click the map (or drag the
 * pin) to set a coordinate pair, or use the browser's own
 * geolocation ("Use my location"). Used for the booking delivery
 * pin (B) and the warehouse coordinate pin. Loaded via next/dynamic
 * with ssr:false by the forms (Leaflet needs the DOM).
 *
 * Honesty: no pin is shown until a point is actually picked; a
 * denied/failed geolocation says so and leaves the value untouched.
 */

export type { LatLng };

function pickerIcon(label: string, variant: "a" | "b" | "wh"): L.DivIcon {
  if (variant === "wh") {
    return L.divIcon({
      className: "bla-wh-wrap",
      html: `<span class="bla-wh"><span class="bla-wh-code">${label}</span></span>`,
      iconSize: [60, 24],
      iconAnchor: [30, 12],
    });
  }
  return L.divIcon({
    className: "bla-pin-wrap",
    html: `<span class="bla-ab-pin bla-pin-${variant}"><span class="bla-pin-letter">${label}</span></span>`,
    iconSize: [32, 40],
    iconAnchor: [16, 38],
  });
}

function ClickHandler({ onPick }: { onPick: (point: LatLng) => void }) {
  useMapEvents({
    click(event) {
      onPick({
        latitude: roundCoordinate(event.latlng.lat),
        longitude: roundCoordinate(event.latlng.lng),
      });
    },
  });
  return null;
}

/** Keep the picked point in view when it is set from outside the map
 *  (geolocation, typed lat/lng) without fighting map clicks. */
function ViewSync({ value }: { value: LatLng | null }) {
  const map = useMap();
  const lastRef = useRef<string>("");
  useEffect(() => {
    if (!value) return;
    const key = `${value.latitude},${value.longitude}`;
    if (key === lastRef.current) return;
    lastRef.current = key;
    map.setView([value.latitude, value.longitude], Math.max(map.getZoom(), 13));
  }, [value, map]);
  return null;
}

export interface LocationPickerProps {
  /** Accessible name, e.g. "Delivery location" / "Warehouse location". */
  label: string;
  value: LatLng | null;
  onChange: (value: LatLng | null) => void;
  /** Pin letter/variant: B (red) for delivery, warehouse chip for WH. */
  pinLabel?: string;
  pinVariant?: "a" | "b" | "wh";
  showUseMyLocation?: boolean;
  heightClassName?: string;
}

export function LocationPicker({
  label,
  value,
  onChange,
  pinLabel = "B",
  pinVariant = "b",
  showUseMyLocation = true,
  heightClassName = "h-[260px]",
}: LocationPickerProps) {
  const [geoError, setGeoError] = useState<string | null>(null);
  const [locating, setLocating] = useState(false);
  const validValue =
    value && isValidLatLng(value.latitude, value.longitude) ? value : null;

  function useMyLocation() {
    setGeoError(null);
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      setGeoError("This browser does not support location. Tap the map instead.");
      return;
    }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setLocating(false);
        onChange({
          latitude: roundCoordinate(position.coords.latitude),
          longitude: roundCoordinate(position.coords.longitude),
        });
      },
      () => {
        setLocating(false);
        setGeoError(
          "Could not get your location (permission denied or unavailable). Tap the map instead.",
        );
      },
      { enableHighAccuracy: true, timeout: 15_000 },
    );
  }

  const buttonClass =
    "rounded-md border border-border bg-card px-3 py-2 text-[12px] font-semibold text-ink disabled:opacity-60";

  return (
    <div className="flex flex-col gap-2">
      <div
        className={`relative ${heightClassName} w-full overflow-hidden rounded-lg border border-border`}
        role="group"
        aria-label={`${label} map — tap to set the pin`}
      >
        <MapContainer
          center={
            validValue
              ? [validValue.latitude, validValue.longitude]
              : [NEPAL_CENTRE[0], NEPAL_CENTRE[1]]
          }
          zoom={validValue ? 13 : DEFAULT_MAP_ZOOM}
          style={{ height: "100%", width: "100%" }}
        >
          <TileLayer url={OSM_TILE_URL} attribution={OSM_ATTRIBUTION} />
          <ClickHandler onPick={onChange} />
          <ViewSync value={validValue} />
          {validValue ? (
            <Marker
              position={[validValue.latitude, validValue.longitude]}
              icon={pickerIcon(pinLabel, pinVariant)}
              draggable
              eventHandlers={{
                dragend: (event) => {
                  const latlng = (event.target as L.Marker).getLatLng();
                  onChange({
                    latitude: roundCoordinate(latlng.lat),
                    longitude: roundCoordinate(latlng.lng),
                  });
                },
              }}
            />
          ) : null}
        </MapContainer>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {showUseMyLocation ? (
          <button
            type="button"
            className={buttonClass}
            onClick={useMyLocation}
            disabled={locating}
          >
            {locating ? "Getting your location…" : "Use my location"}
          </button>
        ) : null}
        {validValue ? (
          <button type="button" className={buttonClass} onClick={() => onChange(null)}>
            Clear pin
          </button>
        ) : null}
        <span className="text-[12px] text-ink-2" role="status">
          {validValue
            ? `${label} pin: ${formatLatLng(validValue)} — tap the map or drag the pin to move it.`
            : `${label} not set — tap the map to drop the pin.`}
        </span>
      </div>
      {geoError ? (
        <p role="alert" className="text-[12px] font-medium text-warning">
          {geoError}
        </p>
      ) : null}
    </div>
  );
}

export default LocationPicker;
