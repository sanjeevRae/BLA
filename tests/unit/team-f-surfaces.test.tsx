// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

import {
  RecipientShare,
  recipientShareMessage,
  trackingUrlFor,
  whatsAppShareHref,
} from "@/components/bookings/RecipientShare";
import { DetailedTrackGate } from "@/components/tracking/DetailedTrackGate";
import { ROLE_PERMISSIONS } from "@/lib/permissions/catalog";

/**
 * Team F surfaces: every previously stranded grant now has a route,
 * the OTP door flow never exposes the code to staff/rider surfaces,
 * and package hold only applies where it blocks onward movement.
 */

const root = path.resolve(__dirname, "../..");
const pageExists = (rel: string) =>
  existsSync(path.join(root, "src/app/(dashboards)", rel, "page.tsx"));

describe("stranded-permission surfaces exist", () => {
  it("warehouse invite + audit, finance audit, support reads, pricing", () => {
    for (const rel of [
      "warehouse/invite",
      "warehouse/audit",
      "finance/audit",
      "support/bookings",
      "support/bookings/[id]",
      "support/transfers",
      "support/transfers/[id]",
      "support/vendors",
      "support/vendors/[id]",
      "admin/pricing",
      "super-admin/pricing",
    ]) {
      expect(pageExists(rel), rel).toBe(true);
    }
  });

  it("the grants behind those surfaces are held by the intended roles", () => {
    expect(ROLE_PERMISSIONS.WAREHOUSE_ADMIN).toContain("user.invite");
    expect(ROLE_PERMISSIONS.WAREHOUSE_ADMIN).toContain("audit.read");
    expect(ROLE_PERMISSIONS.FINANCE).toContain("audit.read");
    expect(ROLE_PERMISSIONS.SUPPORT).toContain("booking.read_all");
    expect(ROLE_PERMISSIONS.SUPPORT).toContain("transfer.read_all");
    expect(ROLE_PERMISSIONS.SUPPORT).toContain("vendor.read_all");
    expect(ROLE_PERMISSIONS.SUPPORT).toContain("package.hold");
    expect(ROLE_PERMISSIONS.ADMIN).toContain("pricing.manage");
    expect(ROLE_PERMISSIONS.ADMIN).toContain("service_area.manage");
    expect(ROLE_PERMISSIONS.SUPER_ADMIN).toContain("pricing.manage");
  });

  it("support booking detail is wired read-only", () => {
    const page = readFileSync(
      path.join(root, "src/app/(dashboards)/support/bookings/[id]/page.tsx"),
      "utf8",
    );
    expect(page).toContain("readOnly");
  });

  it("vendor settlement detail only renders Actions when an action exists", () => {
    const pages = readFileSync(path.join(root, "src/components/finance/pages.tsx"), "utf8");
    expect(pages).toContain("const hasActions =");
    expect(pages).toContain("{hasActions ? (");
  });
});

describe("package hold lifecycle guard", () => {
  // Parsed from source: the service module is server-only and cannot
  // be imported into a jsdom unit test.
  const service = readFileSync(path.join(root, "src/server/services/packages.ts"), "utf8");
  const block = service.match(/HOLDABLE_STATUSES[^=]*= \[([^\]]+)\]/)?.[1] ?? "";
  const HOLDABLE_STATUSES = [...block.matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]);

  it("holds only pre-dispatch / pre-assignment states", () => {
    expect(HOLDABLE_STATUSES.length).toBeGreaterThan(0);
    expect(HOLDABLE_STATUSES).toContain("READY_FOR_DISPATCH");
    expect(HOLDABLE_STATUSES).toContain("READY_FOR_DELIVERY");
    for (const blocked of [
      "TRANSFER_ASSIGNED",
      "DISPATCHED",
      "IN_TRANSIT",
      "DELIVERY_ASSIGNED",
      "OUT_FOR_DELIVERY",
      "DELIVERY_ATTEMPTED",
      "DELIVERED",
      "CANCELLED",
    ]) {
      expect(HOLDABLE_STATUSES, blocked).not.toContain(blocked);
    }
  });
});

describe("recipient WhatsApp share", () => {
  it("builds a wa.me link with tracking URL and door-only instructions, no code", () => {
    const trackingUrl = trackingUrlFor("https://bla.example.com/", "BLA-123");
    expect(trackingUrl).toBe("https://bla.example.com/track/BLA-123");
    const message = recipientShareMessage({
      recipientName: "Asha",
      trackingId: "BLA-123",
      trackingUrl,
    });
    expect(message).toContain(trackingUrl);
    expect(message).toContain("only when your parcel is at your door");
    expect(message).not.toMatch(/\b\d{6}\b/);
    const href = whatsAppShareHref({ recipientPhone: "9812345678", message });
    expect(href).toContain("https://wa.me/9779812345678?text=");
    expect(decodeURIComponent(href ?? "")).toContain(trackingUrl);
  });

  it("renders the share link for the recipient number", () => {
    render(
      <RecipientShare
        recipientName="Asha"
        recipientPhone="+977 981-2345678"
        trackingId="BLA-123"
        baseUrl="https://bla.example.com"
      />,
    );
    const link = screen.getByRole("link", { name: /WhatsApp tracking link/ });
    expect(link.getAttribute("href")).toContain("https://wa.me/9779812345678");
  });
});

describe("tracking page delivery code", () => {
  function mockDetails(body: Record<string, unknown>) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => body,
      })),
    );
  }

  async function submitPhone() {
    fireEvent.change(screen.getByLabelText("Recipient phone number"), {
      target: { value: "9812345678" },
    });
    fireEvent.click(screen.getByRole("button", { name: "View details" }));
    await waitFor(() => expect(screen.getByText(/Recipient:/)).toBeTruthy());
  }

  it("shows the live code with door-only warning after phone verification", async () => {
    mockDetails({
      recipientName: "Asha",
      status: "OUT_FOR_DELIVERY",
      deliveryCode: "482913",
      timeline: [],
      proofOfDelivery: null,
    });
    render(<DetailedTrackGate trackingId="BLA-123" />);
    await submitPhone();
    expect(screen.getByText("482913")).toBeTruthy();
    expect(screen.getByText(/Give the rider this code only at your door/)).toBeTruthy();
    expect(screen.getByText(/Never share it by phone or message/)).toBeTruthy();
  });

  it("explains a missing live code while out for delivery", async () => {
    mockDetails({
      recipientName: "Asha",
      status: "OUT_FOR_DELIVERY",
      deliveryCode: null,
      timeline: [],
      proofOfDelivery: null,
    });
    render(<DetailedTrackGate trackingId="BLA-123" />);
    await submitPhone();
    expect(screen.getByText(/Ask the rider for a new code at your door/)).toBeTruthy();
  });
});
