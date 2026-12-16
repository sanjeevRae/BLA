// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("react-leaflet", () => ({
  MapContainer: (props: { children?: React.ReactNode }) => (
    <div data-testid="live-map">{props.children}</div>
  ),
  TileLayer: () => null,
  Marker: () => null,
  Circle: () => null,
  Polyline: () => null,
  useMap: () => ({ fitBounds: vi.fn(), setView: vi.fn(), getZoom: () => 7 }),
}));

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { LiveOperationsBoard } from "@/components/live-operations/LiveOperationsBoard";
import type {
  LiveOperationDetail,
  LiveOperationItem,
} from "@/components/live-operations/types";

/**
 * Team E — the open detail drawer refreshes on the same poll as the
 * list (Refresh button drives the identical refreshList path), and
 * low accuracy is shown honestly (badge + km radius).
 */

const NOW_ISO = new Date().toISOString();

const item: LiveOperationItem = {
  trackingSessionId: "sess-1",
  driverId: "driver-1",
  driverName: "Low Accuracy Driver",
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
  packageCount: 250,
  deliveredCount: 3,
  remainingCount: 247,
  location: {
    latitude: 27.7,
    longitude: 85.33,
    accuracyMeters: 2_500,
    accuracyState: "LOW",
    lowAccuracy: true,
    lastRecordedAt: NOW_ISO,
    lastReceivedAt: NOW_ISO,
    positionAgeSeconds: 5,
    stationary: true,
  },
  freshnessState: "FRESH",
};

function detail(trackingId: string): LiveOperationDetail {
  return {
    ...item,
    packages: [
      {
        packageId: "pkg-1",
        trackingId,
        packageStatus: "OUT_FOR_DELIVERY",
        assignmentStatus: "IN_PROGRESS",
      },
    ],
    packagesTotal: 250,
    packagesLimit: 100,
    packagesOffset: 0,
    packagesTruncated: true,
  };
}

let currentDetail = detail("BLA1001");
let detailCalls = 0;

beforeEach(() => {
  currentDetail = detail("BLA1001");
  detailCalls = 0;
  globalThis.fetch = vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url === "/api/live-operations/sess-1") {
      detailCalls += 1;
      return { ok: true, status: 200, json: async () => currentDetail } as Response;
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        items: [item],
        total: 1,
        generatedAt: NOW_ISO,
        latestReceivedAt: NOW_ISO,
      }),
    } as Response;
  }) as typeof fetch;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("live operations drawer refresh + low accuracy", () => {
  it("shows low accuracy honestly and refreshes the open drawer on poll refresh", async () => {
    render(
      <LiveOperationsBoard
        basePath="/warehouse"
        permissions={["operations.live_view"]}
        warehouseOptions={[{ id: "wh-ktm", code: "KTM", name: "Kathmandu" }]}
        warehouseCoords={{}}
        initialWarehouseId={null}
      />,
    );

    // Low-accuracy badge + km radius + stationary in the list row.
    expect(await screen.findByText("Low accuracy")).toBeTruthy();
    expect(screen.getByText(/low accuracy ±2\.5 km/)).toBeTruthy();
    expect(screen.getByText(/stationary/)).toBeTruthy();

    // Open the drawer.
    fireEvent.click(screen.getByText("Low Accuracy Driver"));
    expect(await screen.findByText("BLA1001")).toBeTruthy();
    expect(screen.getByText(/Showing the first 1 of 250 packages/)).toBeTruthy();
    expect(detailCalls).toBe(1);

    // Server state moves on; the poll refresh (Refresh button =
    // same refreshList the poller calls) updates the open drawer
    // without re-selecting the row.
    currentDetail = detail("BLA2002");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("BLA2002")).toBeTruthy();
    await waitFor(() => expect(detailCalls).toBe(2));
    expect(screen.queryByText("BLA1001")).toBeNull();
  });
});
