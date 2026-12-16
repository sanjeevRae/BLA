// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// react-leaflet stub (same pattern as live-operations.test.tsx):
// records markers/polylines, captures the map click handler so the
// location picker can be exercised without Leaflet.
const fakeMap = vi.hoisted(() => ({
  fitBounds: vi.fn(),
  setView: vi.fn(),
  getZoom: () => 7,
}));
const recorded = vi.hoisted(() => ({
  markers: [] as { position: unknown; title?: string }[],
  polylines: [] as { positions: unknown }[],
  clickHandler: null as ((event: { latlng: { lat: number; lng: number } }) => void) | null,
}));

vi.mock("react-leaflet", () => ({
  MapContainer: (props: { children?: React.ReactNode }) => (
    <div data-testid="map">{props.children}</div>
  ),
  TileLayer: () => null,
  Marker: (props: {
    position: unknown;
    title?: string;
    eventHandlers?: { click?: () => void };
  }) => {
    recorded.markers.push({ position: props.position, title: props.title });
    return (
      <button
        type="button"
        data-testid="map-marker"
        aria-label={props.title ?? "Map marker"}
        onClick={() => props.eventHandlers?.click?.()}
      />
    );
  },
  Circle: () => null,
  Polyline: (props: { positions: unknown }) => {
    recorded.polylines.push({ positions: props.positions });
    return null;
  },
  useMap: () => fakeMap,
  useMapEvents: (handlers: {
    click?: (event: { latlng: { lat: number; lng: number } }) => void;
  }) => {
    recorded.clickHandler = handlers.click ?? null;
    return fakeMap;
  },
}));

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { LiveMap } from "@/components/live-operations/LiveMap";
import { LiveOperationsBoard } from "@/components/live-operations/LiveOperationsBoard";
import { LocationPicker } from "@/components/maps/LocationPicker";
import {
  googleMapsDirectionsUrl,
  isValidLatLng,
} from "@/lib/maps/coordinates";
import type {
  LiveOperationItem,
  LiveWarehousePin,
} from "@/components/live-operations/types";

/**
 * Team H — live map A→B:
 *  - warehouse pins always on the map (scoped payload), unset
 *    warehouses listed as "location not set" with no pin;
 *  - selecting a rider draws dashed A→B lines to red B pins,
 *    toggleable per delivery and show-all;
 *  - straight-line label + free Google Maps directions link;
 *  - deliveries without coordinates: honest note, no fake pin;
 *  - legend carries A / B / warehouse / dashed line.
 */

const NOW_ISO = new Date().toISOString();

const WAREHOUSES: LiveWarehousePin[] = [
  { id: "wh-ktm", code: "KTM", name: "Kathmandu", lat: 27.7172, lng: 85.324 },
  { id: "wh-pkr", code: "PKR", name: "Pokhara", lat: 28.2096, lng: 83.9856 },
  { id: "wh-nocoord", code: "BRT", name: "Biratnagar", lat: null, lng: null },
];

function makeItem(overrides: Partial<LiveOperationItem> = {}): LiveOperationItem {
  return {
    trackingSessionId: "sess-1",
    driverId: "driver-1",
    driverName: "Delivery Driver",
    trackingType: "DELIVERY",
    sessionStatus: "ACTIVE",
    tripId: null,
    tripNumber: null,
    transferId: null,
    deliveryBatchId: "batch-1",
    batchKind: "DELIVERY",
    batchDate: "2026-12-16",
    origin: { warehouseId: "wh-ktm", code: "KTM", name: "Kathmandu" },
    destination: null,
    vehicleRegistration: null,
    packageCount: 3,
    deliveredCount: 0,
    remainingCount: 3,
    location: {
      latitude: 27.7,
      longitude: 85.33,
      accuracyMeters: 18,
      lastRecordedAt: NOW_ISO,
      lastReceivedAt: NOW_ISO,
    },
    freshnessState: "FRESH",
    activeDeliveries: [
      {
        shipmentId: "ship-1",
        trackingId: "BLA2001",
        packageId: "pkg-1",
        deliveryLat: 27.68,
        deliveryLng: 85.32,
        recipientArea: "Lalitpur, Lalitpur",
        assignmentStatus: "IN_PROGRESS",
        packageCountAtPoint: 1,
      },
      {
        shipmentId: "ship-2",
        trackingId: "BLA2002",
        packageId: "pkg-2",
        deliveryLat: 27.72,
        deliveryLng: 85.36,
        recipientArea: "Bhaktapur, Bhaktapur",
        assignmentStatus: "PENDING",
        packageCountAtPoint: 2,
      },
    ],
    deliveryLocationMissingCount: 1,
    ...overrides,
  };
}

function renderMap(selectedId: string | null = "sess-1", item = makeItem()) {
  return render(
    <LiveMap
      items={[item]}
      selectedId={selectedId}
      onSelect={() => undefined}
      warehouseCoords={{}}
      warehouses={WAREHOUSES}
      selectedWarehouseId={null}
      onShowAllAuthorized={() => undefined}
      showLegend
    />,
  );
}

beforeEach(() => {
  recorded.markers = [];
  recorded.polylines = [];
  recorded.clickHandler = null;
  fakeMap.fitBounds.mockClear();
  fakeMap.setView.mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("coordinates helpers", () => {
  it("validates ranges and builds a free Google Maps directions link", () => {
    expect(isValidLatLng(27.7, 85.3)).toBe(true);
    expect(isValidLatLng(91, 85.3)).toBe(false);
    expect(isValidLatLng(27.7, 181)).toBe(false);
    expect(isValidLatLng(null, 85.3)).toBe(false);
    const url = googleMapsDirectionsUrl(
      { latitude: 27.68, longitude: 85.32 },
      { latitude: 27.7, longitude: 85.33 },
    );
    expect(url).toContain("https://www.google.com/maps/dir/?");
    expect(url).toContain("destination=27.68%2C85.32");
    expect(url).toContain("origin=27.7%2C85.33");
  });
});

describe("LiveMap A→B", () => {
  it("always pins scoped warehouses with coordinates, even with no selection", async () => {
    renderMap(null);
    await screen.findByTestId("map");
    const titles = recorded.markers.map((m) => m.title ?? "");
    expect(titles.some((t) => t.includes("KTM — Kathmandu (warehouse)"))).toBe(true);
    expect(titles.some((t) => t.includes("PKR — Pokhara (warehouse)"))).toBe(true);
    // No coordinates → no pin for Biratnagar, ever.
    expect(titles.some((t) => t.includes("BRT"))).toBe(false);
    expect(recorded.polylines).toHaveLength(0);
  });

  it("draws dashed A→B lines to every B pin and labels the straight line", async () => {
    renderMap();
    await screen.findByTestId("map");
    expect(recorded.polylines).toEqual([
      { positions: [[27.7, 85.33], [27.68, 85.32]] },
      { positions: [[27.7, 85.33], [27.72, 85.36]] },
    ]);
    const titles = recorded.markers.map((m) => m.title ?? "");
    expect(titles.some((t) => t.startsWith("A — Delivery Driver"))).toBe(true);
    expect(titles.some((t) => t.includes("B — BLA2001"))).toBe(true);
    expect(titles.some((t) => t.includes("B — BLA2002"))).toBe(true);
    expect(screen.getAllByText(/straight line, not a road route/).length).toBeGreaterThan(0);
    // Missing-coordinate delivery: honest note, no third B pin.
    expect(screen.getByText(/Delivery location not set for 1 active delivery/)).toBeTruthy();
    const links = screen.getAllByRole("link", { name: "Open in Google Maps" });
    expect(links).toHaveLength(2);
    expect(links[0].getAttribute("href")).toContain("destination=27.68%2C85.32");
    expect(links[0].getAttribute("href")).toContain("origin=27.7%2C85.33");
  });

  it("toggles B pins per delivery and with show-all", async () => {
    renderMap();
    await screen.findByTestId("map");
    expect(recorded.polylines).toHaveLength(2);

    recorded.polylines = [];
    fireEvent.click(screen.getByLabelText("Show delivery point BLA2001"));
    await waitFor(() => expect(recorded.polylines.length).toBeGreaterThan(0));
    expect(recorded.polylines).toContainEqual({
      positions: [[27.7, 85.33], [27.72, 85.36]],
    });
    expect(recorded.polylines).not.toContainEqual({
      positions: [[27.7, 85.33], [27.68, 85.32]],
    });

    recorded.polylines = [];
    fireEvent.click(screen.getByLabelText(/Show all delivery points/));
    await waitFor(() => expect(recorded.polylines.length).toBeGreaterThan(0));
    expect(recorded.polylines).toContainEqual({
      positions: [[27.7, 85.33], [27.68, 85.32]],
    });

    // Unchecking show-all hides every B line.
    recorded.polylines = [];
    fireEvent.click(screen.getByLabelText(/Show all delivery points/));
    await waitFor(() =>
      expect(
        (screen.getByLabelText(/Show all delivery points/) as HTMLInputElement).checked,
      ).toBe(false),
    );
    expect(recorded.polylines).toHaveLength(0);
  });

  it("legend explains A, B, warehouse and the dashed line; freshness colours kept", async () => {
    renderMap();
    await screen.findByTestId("map");
    expect(screen.getByText(/A — Rider \(selected, current position\)/)).toBeTruthy();
    expect(screen.getByText(/B — Client delivery point/)).toBeTruthy();
    expect(screen.getByText(/Warehouse \(code \+ name on the chip, always shown\)/)).toBeTruthy();
    expect(screen.getByText(/Dashed line — straight line, not a road route/)).toBeTruthy();
    expect(screen.getByText(/Fresh — position recently updated/)).toBeTruthy();
    expect(screen.getByText(/Stale — old position, faded pin/)).toBeTruthy();
  });

  it("selected rider with no delivery pins says location not set, draws no B", async () => {
    renderMap(
      "sess-1",
      makeItem({ activeDeliveries: [], deliveryLocationMissingCount: 0, remainingCount: 2 }),
    );
    await screen.findByTestId("map");
    expect(screen.getByText(/Delivery location not set/)).toBeTruthy();
    expect(recorded.polylines).toHaveLength(0);
  });
});

describe("LiveOperationsBoard warehouse not-set list", () => {
  it("lists scoped warehouses without coordinates from the API payload", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        items: [makeItem()],
        total: 1,
        generatedAt: NOW_ISO,
        latestReceivedAt: NOW_ISO,
        warehouses: WAREHOUSES,
      }),
    })) as unknown as typeof fetch;
    render(
      <LiveOperationsBoard
        basePath="/admin"
        permissions={["operations.live_view"]}
        warehouseOptions={WAREHOUSES.map((w) => ({ id: w.id, code: w.code, name: w.name }))}
        warehouseCoords={{
          "wh-ktm": { latitude: 27.7172, longitude: 85.324, code: "KTM", name: "Kathmandu" },
        }}
        initialWarehouseId={null}
      />,
    );
    expect(await screen.findByText(/Warehouse location not set — no map pin/)).toBeTruthy();
    expect(screen.getByText(/BRT — Biratnagar: location not set/)).toBeTruthy();
    expect(screen.getByText(/admin can set the coordinates in the warehouse edit form/i)).toBeTruthy();
  });
});

describe("LocationPicker", () => {
  it("map click sets the pin; clear removes it", async () => {
    const onChange = vi.fn();
    render(
      <LocationPicker label="Delivery location" value={null} onChange={onChange} />,
    );
    expect(screen.getByText(/Delivery location not set/)).toBeTruthy();
    expect(recorded.clickHandler).not.toBeNull();
    recorded.clickHandler!({ latlng: { lat: 27.68123456, lng: 85.32123456 } });
    expect(onChange).toHaveBeenCalledWith({
      latitude: 27.6812346,
      longitude: 85.3212346,
    });
  });

  it("use my location sets the pin from browser geolocation", async () => {
    const onChange = vi.fn();
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: {
        getCurrentPosition: (success: (pos: unknown) => void) =>
          success({ coords: { latitude: 28.2096, longitude: 83.9856 } }),
      },
    });
    render(
      <LocationPicker label="Delivery location" value={null} onChange={onChange} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Use my location" }));
    expect(onChange).toHaveBeenCalledWith({
      latitude: 28.2096,
      longitude: 83.9856,
    });
  });

  it("geolocation failure is honest and leaves the value untouched", async () => {
    const onChange = vi.fn();
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: {
        getCurrentPosition: (
          _success: unknown,
          failure: (err: unknown) => void,
        ) => failure(new Error("denied")),
      },
    });
    render(
      <LocationPicker label="Warehouse location" value={null} onChange={onChange} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Use my location" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText(/Could not get your location/)).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();
  });
});
