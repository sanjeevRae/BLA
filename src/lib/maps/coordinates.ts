/**
 * Coordinate helpers shared by the live map (A→B), the booking
 * delivery-location picker and the warehouse coordinate picker.
 *
 * Routing choice (documented, deliberate): the map draws a DASHED
 * STRAIGHT LINE from the rider (A) to the client delivery point (B)
 * and offers a free "Open in Google Maps" directions link. No OSRM
 * (or other routing engine) is called: the public OSRM demo server's
 * fair-use policy does not allow production traffic, and a self-hosted
 * router is infrastructure this feature does not need. The dashed
 * line is always labelled "straight line, not a road route" so it is
 * never mistaken for turn-by-turn routing or an ETA.
 */

export interface LatLng {
  latitude: number;
  longitude: number;
}

export function isValidLatitude(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= -90 && value <= 90;
}

export function isValidLongitude(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && value >= -180 && value <= 180
  );
}

export function isValidLatLng(
  latitude: unknown,
  longitude: unknown,
): latitude is number {
  return isValidLatitude(latitude) && isValidLongitude(longitude);
}

/** Round to 7 decimal places — the precision of the Decimal(10,7)
 *  columns that store warehouse / delivery coordinates. */
export function roundCoordinate(value: number): number {
  return Math.round(value * 1e7) / 1e7;
}

export function formatLatLng(point: LatLng): string {
  return `${point.latitude.toFixed(6)}, ${point.longitude.toFixed(6)}`;
}

/**
 * Free Google Maps directions link (no API key, no quota): opens
 * Google Maps with driving directions from `origin` (the rider, A)
 * to `destination` (the client delivery point, B). When the rider
 * position is unknown the origin is omitted and Google Maps uses
 * the viewer's own location.
 */
export function googleMapsDirectionsUrl(
  destination: LatLng,
  origin?: LatLng | null,
): string {
  const params = new URLSearchParams({
    api: "1",
    destination: `${destination.latitude},${destination.longitude}`,
    travelmode: "driving",
  });
  if (origin && isValidLatLng(origin.latitude, origin.longitude)) {
    params.set("origin", `${origin.latitude},${origin.longitude}`);
  }
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}
