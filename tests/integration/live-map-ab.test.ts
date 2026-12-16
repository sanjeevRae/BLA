import { readFileSync } from "node:fs";
import { join } from "node:path";

import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

/**
 * Team H — live map A→B service plumbing against bla_test:
 *  - list payload warehouses[] is scoped per role (global admin sees
 *    all, warehouse admin only their membership), coordinates from
 *    the PRIMARY WarehouseAddress, null when unset;
 *  - item.activeDeliveries carries only still-active DELIVERY
 *    assignments with package delivery coordinates (area only, no
 *    recipient name/phone/address), and
 *    deliveryLocationMissingCount counts the rest honestly;
 *  - a scoped actor never receives another warehouse's session,
 *    warehouses or delivery points;
 *  - booking schemas range-check the delivery pin, both-or-neither.
 */

function loadEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match) out[match[1]] = match[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const email = (label: string) => `hab-${label}-${RUN}@bla.test`;

let prisma: import("@prisma/client").PrismaClient;
let liveOpsSvc: typeof import("@/server/services/live-operations");
let bookingsSvc: typeof import("@/server/services/bookings");
let catalog: typeof import("@/lib/permissions/catalog");

type Actor = Awaited<ReturnType<typeof actorFor>>;

const fx: Record<string, string> = {};
let adminActor: Actor;
let waActor: Actor;

async function actorFor(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      roles: {
        include: {
          role: { include: { permissions: { include: { permission: true } } } },
        },
      },
      memberships: { where: { revokedAt: null }, include: { role: true } },
    },
  });
  if (!user) throw new Error("fixture user missing");
  const roles: string[] = [];
  const permissions = new Set<string>();
  for (const userRole of user.roles) {
    if (!userRole.role.isActive) continue;
    roles.push(userRole.role.code);
    for (const rp of userRole.role.permissions) permissions.add(rp.permission.code);
  }
  return {
    userId: user.id,
    email: user.email,
    fullName: user.fullName,
    status: user.status,
    mustChangePassword: user.mustChangePassword,
    roles: roles as never[],
    primaryRole: catalog.primaryRoleFor(roles as never[]),
    permissions,
    warehouseIds: user.memberships.map((m) => m.warehouseId),
    membershipRoles: user.memberships.map((m) => ({
      warehouseId: m.warehouseId,
      roleCode: m.role.code as never,
    })),
    vendorId: null,
    vendorRole: null,
    driverId: null,
    customerId: null,
    landingPath: catalog.landingPathForRoles(roles as never[]),
  };
}

async function makeUser(label: string, roleCode: string): Promise<string> {
  const { hash } = await import("bcryptjs");
  const user = await prisma.user.create({
    data: {
      email: email(label),
      fullName: `HAB ${label} ${RUN}`,
      passwordHash: await hash("Fixture#2026", 10),
      status: "ACTIVE",
      emailVerifiedAt: new Date(),
    },
  });
  const role = await prisma.role.findUnique({ where: { code: roleCode } });
  if (!role) throw new Error(`role missing: ${roleCode}`);
  await prisma.userRole.create({
    data: { userId: user.id, roleId: role.id, assignedById: fx.adminUser ?? user.id },
  });
  return user.id;
}

async function makeRiderSession(opts: {
  label: string;
  warehouseId: string;
  packages: { trackingId: string; lat: string | null; lng: string | null }[];
}) {
  const userId = await makeUser(opts.label, "RIDER");
  const driver = await prisma.driver.create({
    data: {
      userId,
      homeWarehouseId: opts.warehouseId,
      licenseNumber: `LIC-HAB-${opts.label}-${RUN}`,
      licenseExpiry: new Date("2028-01-01"),
    },
  });
  const batch = await prisma.deliveryBatch.create({
    data: {
      riderId: driver.id,
      warehouseId: opts.warehouseId,
      batchDate: new Date(),
      kind: "DELIVERY",
      status: "OPEN",
      createdById: fx.adminUser,
    },
  });
  for (const [index, pkg] of opts.packages.entries()) {
    const row = await prisma.package.create({
      data: {
        trackingId: pkg.trackingId,
        shipmentId: fx.shipmentId,
        orderId: fx.orderId,
        recipientName: "Secret Recipient",
        recipientPhone: "9779800000000",
        deliveryAddress: "Secret Street 1",
        deliveryCity: "Lalitpur",
        deliveryDistrict: "Lalitpur",
        deliveryLatitude: pkg.lat,
        deliveryLongitude: pkg.lng,
        declaredWeightKg: "1.000",
        description: "Parcel",
      },
    });
    await prisma.deliveryAssignment.create({
      data: {
        packageId: row.id,
        driverId: driver.id,
        batchId: batch.id,
        kind: "DELIVERY",
        status: index === 0 ? "IN_PROGRESS" : "PENDING",
        assignedById: fx.adminUser,
      },
    });
  }
  const session = await prisma.trackingSession.create({
    data: {
      driverId: driver.id,
      deliveryBatchId: batch.id,
      trackingType: "DELIVERY",
      originWarehouseId: opts.warehouseId,
      status: "ACTIVE",
      startReason: "DRIVER",
      permissionAcknowledgedAt: new Date(),
    },
  });
  await prisma.driverCurrentLocation.create({
    data: {
      driverId: driver.id,
      trackingSessionId: session.id,
      latitude: 27.7,
      longitude: 85.33,
      accuracyMeters: 10,
      lastRecordedAt: new Date(),
      lastReceivedAt: new Date(),
      freshnessState: "FRESH",
      activeBatchId: batch.id,
    },
  });
  return session.id;
}

beforeAll(async () => {
  const root = process.cwd();
  const env = {
    ...loadEnvFile(join(root, "prisma/.env")),
    ...loadEnvFile(join(root, ".env.local")),
  };
  const url = env.DATABASE_URL ?? "";
  if (!url.includes("/bla_dev")) throw new Error("Expected the bla_dev DATABASE_URL");
  process.env.DATABASE_URL = url.replace("/bla_dev", "/bla_test");

  const clientModule = await import("@prisma/client");
  prisma = new clientModule.PrismaClient();
  liveOpsSvc = await import("@/server/services/live-operations");
  bookingsSvc = await import("@/server/services/bookings");
  catalog = await import("@/lib/permissions/catalog");

  for (const role of catalog.ROLES) {
    await prisma.role.upsert({
      where: { code: role.code },
      update: { name: role.name, isActive: true },
      create: { code: role.code, name: role.name, description: role.description, isSystem: true },
    });
  }
  for (const permission of catalog.PERMISSIONS) {
    await prisma.permission.upsert({
      where: { code: permission.code },
      update: { name: permission.name, module: permission.module },
      create: { code: permission.code, name: permission.name, module: permission.module },
    });
  }
  for (const [roleCode, permissionCodes] of Object.entries(catalog.ROLE_PERMISSIONS)) {
    const role = await prisma.role.findUnique({ where: { code: roleCode } });
    if (!role) continue;
    for (const code of permissionCodes as string[]) {
      const permission = await prisma.permission.findUnique({ where: { code } });
      if (!permission) continue;
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: role.id, permissionId: permission.id } },
        update: {},
        create: { roleId: role.id, permissionId: permission.id },
      });
    }
  }

  // Warehouses: KTM with coordinates, PKR without.
  const wKtm = await prisma.warehouse.create({
    data: {
      code: `HABK-${RUN}`,
      name: `HAB KTM ${RUN}`,
      district: "Kathmandu",
      city: "Kathmandu",
      province: "Bagmati",
      addresses: {
        create: {
          kind: "PRIMARY",
          addressLine1: "KTM address",
          city: "Kathmandu",
          district: "Kathmandu",
          province: "Bagmati",
          latitude: "27.7172000",
          longitude: "85.3240000",
        },
      },
    },
  });
  const wPkr = await prisma.warehouse.create({
    data: {
      code: `HABP-${RUN}`,
      name: `HAB PKR ${RUN}`,
      district: "Kaski",
      city: "Pokhara",
      province: "Gandaki",
      addresses: {
        create: {
          kind: "PRIMARY",
          addressLine1: "PKR address",
          city: "Pokhara",
          district: "Kaski",
          province: "Gandaki",
        },
      },
    },
  });
  fx.wKtm = wKtm.id;
  fx.wPkr = wPkr.id;

  fx.adminUser = await makeUser("admin", "ADMIN");
  adminActor = await actorFor(fx.adminUser);
  const waUser = await makeUser("wa", "WAREHOUSE_ADMIN");
  const waRole = await prisma.role.findUnique({ where: { code: "WAREHOUSE_ADMIN" } });
  await prisma.warehouseMembership.create({
    data: {
      userId: waUser,
      warehouseId: fx.wKtm,
      roleId: waRole!.id,
      isPrimary: true,
      assignedById: fx.adminUser,
    },
  });
  waActor = await actorFor(waUser);

  const service = await prisma.shippingService.create({
    data: { code: `HABSVC-${RUN}`, name: `HAB Service ${RUN}` },
  });
  const order = await prisma.order.create({
    data: {
      orderNumber: `ORD-HAB-${RUN}`,
      createdById: fx.adminUser,
      createdByRole: "ADMIN",
      senderName: "HAB Sender",
      senderPhone: "9779811111111",
      destinationDistrict: "Lalitpur",
      paymentMethod: "CASH",
      pickupMethod: "WAREHOUSE_DROPOFF",
    },
  });
  fx.orderId = order.id;
  const shipment = await prisma.shipment.create({
    data: {
      shipmentNumber: `SHP-HAB-${RUN}`,
      orderId: order.id,
      originWarehouseId: fx.wKtm,
      routeKind: "INTER_WAREHOUSE",
      shippingServiceId: service.id,
      shippingChargePaisa: BigInt(0),
    },
  });
  fx.shipmentId = shipment.id;

  fx.sessionKtm = await makeRiderSession({
    label: "riderktm",
    warehouseId: fx.wKtm,
    packages: [
      { trackingId: `BLA-HAB-A-${RUN}`, lat: "27.6800000", lng: "85.3200000" },
      { trackingId: `BLA-HAB-B-${RUN}`, lat: null, lng: null },
    ],
  });
  fx.sessionPkr = await makeRiderSession({
    label: "riderpkr",
    warehouseId: fx.wPkr,
    packages: [{ trackingId: `BLA-HAB-C-${RUN}`, lat: "28.2100000", lng: "83.9900000" }],
  });
});

describe("live map A→B service plumbing", () => {
  it("scoped warehouse admin gets only their warehouse pin + their rider's B points", async () => {
    const result = await liveOpsSvc.listLiveOperations(waActor as never, {});
    expect(result.warehouses).toEqual([
      {
        id: fx.wKtm,
        code: `HABK-${RUN}`,
        name: `HAB KTM ${RUN}`,
        lat: 27.7172,
        lng: 85.324,
      },
    ]);
    const ids = result.items.map((item) => item.trackingSessionId);
    expect(ids).toContain(fx.sessionKtm);
    expect(ids).not.toContain(fx.sessionPkr);
    const item = result.items.find((i) => i.trackingSessionId === fx.sessionKtm)!;
    expect(item.activeDeliveries).toEqual([
      {
        shipmentId: fx.shipmentId,
        trackingId: `BLA-HAB-A-${RUN}`,
        packageId: expect.any(String),
        deliveryLat: 27.68,
        deliveryLng: 85.32,
        recipientArea: "Lalitpur, Lalitpur",
        assignmentStatus: "IN_PROGRESS",
        packageCountAtPoint: 1,
      },
    ]);
    expect(item.deliveryLocationMissingCount).toBe(1);
    // Privacy: no recipient name/phone/street anywhere in the payload.
    const payload = JSON.stringify(result);
    expect(payload).not.toContain("Secret Recipient");
    expect(payload).not.toContain("Secret Street");
    expect(payload).not.toContain("9779800000000");
  });

  it("global admin sees every warehouse, unset coordinates as null", async () => {
    const result = await liveOpsSvc.listLiveOperations(adminActor as never, {});
    const ktm = result.warehouses.find((w) => w.id === fx.wKtm);
    const pkr = result.warehouses.find((w) => w.id === fx.wPkr);
    expect(ktm).toMatchObject({ lat: 27.7172, lng: 85.324 });
    expect(pkr).toMatchObject({ lat: null, lng: null });
    const ids = result.items.map((item) => item.trackingSessionId);
    expect(ids).toContain(fx.sessionKtm);
    expect(ids).toContain(fx.sessionPkr);
  });

  it("detail carries the same A→B points; out-of-scope detail is denied", async () => {
    const detail = await liveOpsSvc.getLiveOperationDetail(waActor as never, fx.sessionKtm);
    expect(detail.activeDeliveries).toHaveLength(1);
    expect(detail.deliveryLocationMissingCount).toBe(1);
    await expect(
      liveOpsSvc.getLiveOperationDetail(waActor as never, fx.sessionPkr),
    ).rejects.toThrow();
  });
});

describe("booking delivery pin validation", () => {
  const baseRecipient = {
    name: "Recipient Name",
    phone: "9779811111111",
    addressLine: "Some address",
    city: "Lalitpur",
    district: "Lalitpur",
  };
  const baseBooking = {
    recipient: baseRecipient,
    pickup: { method: "WAREHOUSE_DROPOFF" as const, originWarehouseId: null },
    items: [{ description: "Parcel", quantity: 1, weightKg: 1 }],
  };

  it("accepts a valid pin and no pin; rejects half a pin and out-of-range", () => {
    expect(
      bookingsSvc.createBookingSchema.safeParse({
        ...baseBooking,
        recipient: { ...baseRecipient, deliveryLatitude: 27.68, deliveryLongitude: 85.32 },
      }).success,
    ).toBe(true);
    expect(bookingsSvc.createBookingSchema.safeParse(baseBooking).success).toBe(true);
    expect(
      bookingsSvc.createBookingSchema.safeParse({
        ...baseBooking,
        recipient: { ...baseRecipient, deliveryLatitude: 27.68 },
      }).success,
    ).toBe(false);
    expect(
      bookingsSvc.createBookingSchema.safeParse({
        ...baseBooking,
        recipient: { ...baseRecipient, deliveryLatitude: 91, deliveryLongitude: 85.32 },
      }).success,
    ).toBe(false);
    expect(
      bookingsSvc.createBookingSchema.safeParse({
        ...baseBooking,
        recipient: { ...baseRecipient, deliveryLatitude: 27.68, deliveryLongitude: 181 },
      }).success,
    ).toBe(false);
  });

  it("update schema: omit to keep, both to set, both null to clear, half rejected", () => {
    expect(bookingsSvc.updateBookingSchema.safeParse({}).success).toBe(true);
    expect(
      bookingsSvc.updateBookingSchema.safeParse({
        deliveryLatitude: 27.68,
        deliveryLongitude: 85.32,
      }).success,
    ).toBe(true);
    expect(
      bookingsSvc.updateBookingSchema.safeParse({
        deliveryLatitude: null,
        deliveryLongitude: null,
      }).success,
    ).toBe(true);
    expect(
      bookingsSvc.updateBookingSchema.safeParse({ deliveryLatitude: 27.68 }).success,
    ).toBe(false);
    expect(
      bookingsSvc.updateBookingSchema.safeParse({
        deliveryLatitude: -91,
        deliveryLongitude: 85.32,
      }).success,
    ).toBe(false);
  });
});
