import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { rollupShipmentStatus } from "@/server/services/package-lifecycle";

/**
 * Shipment rollup (lock-gaps audit, team D): the shipment row is
 * locked before packages are read (parallel deliveries of one
 * shipment previously both computed PARTIALLY_DELIVERED and the
 * shipment never advanced), and terminal mixes resolve correctly.
 */
function fakeTx(
  packages: { operationalStatus: string; deliveryStatus: string }[],
) {
  const calls: string[] = [];
  let written: string | null = null;
  const tx = {
    $queryRaw: async () => {
      calls.push("lock");
      return [];
    },
    package: {
      findMany: async () => {
        calls.push("read");
        return packages;
      },
    },
    shipment: {
      updateMany: async (args: { data: { status: string } }) => {
        written = args.data.status;
        return { count: 1 };
      },
    },
  };
  return { tx: tx as never, calls, written: () => written };
}

describe("rollupShipmentStatus", () => {
  it("locks the shipment row before reading packages", async () => {
    const { tx, calls } = fakeTx([
      { operationalStatus: "DELIVERED", deliveryStatus: "DELIVERED" },
    ]);
    await rollupShipmentStatus(tx, "shipment-1");
    expect(calls).toEqual(["lock", "read"]);
  });

  it("all delivered -> DELIVERED", async () => {
    const { tx, written } = fakeTx([
      { operationalStatus: "DELIVERED", deliveryStatus: "DELIVERED" },
      { operationalStatus: "DELIVERED", deliveryStatus: "DELIVERED" },
      { operationalStatus: "CANCELLED", deliveryStatus: "NOT_STARTED" },
    ]);
    await rollupShipmentStatus(tx, "s");
    expect(written()).toBe("DELIVERED");
  });

  it("all returned to sender -> RETURNED", async () => {
    const { tx, written } = fakeTx([
      { operationalStatus: "READY_FOR_DELIVERY", deliveryStatus: "RETURNED_TO_SENDER" },
      { operationalStatus: "READY_FOR_DELIVERY", deliveryStatus: "RETURNED_TO_SENDER" },
    ]);
    await rollupShipmentStatus(tx, "s");
    expect(written()).toBe("RETURNED");
  });

  it("delivered + returned (all terminal) -> PARTIALLY_DELIVERED", async () => {
    const { tx, written } = fakeTx([
      { operationalStatus: "DELIVERED", deliveryStatus: "DELIVERED" },
      { operationalStatus: "READY_FOR_DELIVERY", deliveryStatus: "RETURNED_TO_SENDER" },
    ]);
    await rollupShipmentStatus(tx, "s");
    expect(written()).toBe("PARTIALLY_DELIVERED");
  });

  it("delivered + still in flight -> PARTIALLY_DELIVERED, none -> ACTIVE", async () => {
    const a = fakeTx([
      { operationalStatus: "DELIVERED", deliveryStatus: "DELIVERED" },
      { operationalStatus: "OUT_FOR_DELIVERY", deliveryStatus: "OUT_FOR_DELIVERY" },
    ]);
    await rollupShipmentStatus(a.tx, "s");
    expect(a.written()).toBe("PARTIALLY_DELIVERED");

    const b = fakeTx([
      { operationalStatus: "IN_TRANSIT", deliveryStatus: "NOT_STARTED" },
    ]);
    await rollupShipmentStatus(b.tx, "s");
    expect(b.written()).toBe("ACTIVE");
  });
});
