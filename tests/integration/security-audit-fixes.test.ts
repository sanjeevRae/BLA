import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeAll, describe, expect, it, vi } from "vitest";
import { hash } from "bcryptjs";
import type { PrismaClient } from "@prisma/client";

/**
 * Security-audit fix regressions (H-S1, H-S2, M-S2, M-S6) against the
 * local bla_test database:
 *  - H-S1: a rider with home-warehouse membership cannot read the
 *    warehouse's bookings/packages/batches; warehouse admin/staff
 *    still can; the rider still sees their own batch.
 *  - H-S2: isUnscoped is SUPER_ADMIN/ADMIN only; FINANCE/SUPPORT get
 *    no delivery-batch read, but keep booking.read_all.
 *  - M-S2: MFA-pending sessions cannot change password (except the
 *    mustChangePassword flow); enrolment confirmation is throttled.
 *  - M-S6: OTP plaintext is scrubbed from Notification rows when the
 *    code is superseded (regenerate) and when delivered.
 */

vi.mock("server-only", () => ({}));

function readEnvVar(name: string): string {
  for (const file of [".env.local", "prisma/.env"]) {
    try {
      const text = readFileSync(path.resolve(process.cwd(), file), "utf8");
      const match = text.match(new RegExp(`^${name}=(.+)$`, "m"));
      if (match) return match[1].trim().replace(/^[\"']|[\"']$/g, "");
    } catch {
      // try the next file
    }
  }
  throw new Error(`${name} not found in .env.local or prisma/.env`);
}

const devUrl = readEnvVar("DATABASE_URL");
if (new URL(devUrl).pathname !== "/bla_dev") {
  throw new Error("Integration tests require DATABASE_URL to target bla_dev.");
}
const marker = "/bla_dev";
const idx = devUrl.lastIndexOf(marker);
process.env.DATABASE_URL =
  devUrl.slice(0, idx) + "/bla_test" + devUrl.slice(idx + marker.length);
process.env.MFA_SECRET_ENCRYPTION_KEY = readEnvVar("MFA_SECRET_ENCRYPTION_KEY");

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
const RUN_NUM = String(Math.floor(Math.random() * 90000) + 10000);
const email = (label: string) => `secaudit-${label}-${RUN}@bla.test`;
const phone = (n: number) => `97798${String(n % 1000).padStart(3, "0")}${RUN_NUM}`.slice(0, 13);
const PASSWORD = "SecAudit#2026x";

let prisma: PrismaClient;
let bookingsSvc: typeof import("@/server/services/bookings");
let packagesSvc: typeof import("@/server/services/packages");
let deliveriesSvc: typeof import("@/server/services/deliveries");
let vendorsSvc: typeof import("@/server/services/vendors");
let usersSvc: typeof import("@/server/services/users");
let mfaSvc: typeof import("@/server/services/mfa");
let shared: typeof import("@/server/services/warehouse-ops-shared");
let catalog: typeof import("@/lib/permissions/catalog");
let totpLib: typeof import("@/lib/auth/totp");

const fx: Record<string, string> = {};
type Actor = Awaited<ReturnType<typeof actorFor>>;
let adminActor: Actor;
let waActor: Actor;
let staffActor: Actor;
let riderActor: Actor;
let financeActor: Actor;
let supportActor: Actor;

async function actorFor(userId: string, extra: Record<string, unknown> = {}) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      roles: {
        include: {
          role: { include: { permissions: { include: { permission: true } } } },
        },
      },
      memberships: { where: { revokedAt: null }, include: { role: true } },
      driverProfile: { select: { id: true } },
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
    driverId: user.driverProfile?.id ?? null,
    customerId: null,
    landingPath: catalog.landingPathForRoles(roles as never[]),
    ...extra,
  };
}

async function makeUser(label: string, roleCode: string): Promise<string> {
  const user = await prisma.user.create({
    data: {
      email: email(label),
      fullName: `SecAudit ${label}`,
      passwordHash: await hash(PASSWORD, 10),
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

async function addMembership(userId: string, warehouseId: string, roleCode: string) {
  const role = await prisma.role.findUnique({ where: { code: roleCode } });
  await prisma.warehouseMembership.create({
    data: {
      userId,
      warehouseId,
      roleId: role!.id,
      isPrimary: true,
      assignedById: fx.adminUser,
    },
  });
}

async function makeWarehouse(label: string, code: string, district: string): Promise<string> {
  const existing = await prisma.warehouse.findUnique({ where: { code } });
  const warehouse =
    existing ??
    (await prisma.warehouse.create({
      data: {
        code,
        name: `SecAudit ${label} (shared fixture)`,
        type: "REGIONAL",
        status: "ACTIVE",
        district,
        city: label,
        province: "Bagmati",
        country: "Nepal",
      },
    }));
  await prisma.serviceArea.upsert({
    where: { district_name: { district, name: `${label} Area (shared)` } },
    update: { servingWarehouseId: warehouse.id, isActive: true },
    create: {
      name: `${label} Area (shared)`,
      district,
      city: label,
      province: "Bagmati",
      servingWarehouseId: warehouse.id,
    },
  });
  return warehouse.id;
}

beforeAll(async () => {
  const clientModule = await import("@prisma/client");
  prisma = new clientModule.PrismaClient();
  bookingsSvc = await import("@/server/services/bookings");
  packagesSvc = await import("@/server/services/packages");
  deliveriesSvc = await import("@/server/services/deliveries");
  vendorsSvc = await import("@/server/services/vendors");
  usersSvc = await import("@/server/services/users");
  mfaSvc = await import("@/server/services/mfa");
  shared = await import("@/server/services/warehouse-ops-shared");
  catalog = await import("@/lib/permissions/catalog");
  totpLib = await import("@/lib/auth/totp");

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
  const roleRows = await prisma.role.findMany();
  const permissionRows = await prisma.permission.findMany();
  const roleId = new Map(roleRows.map((r) => [r.code, r.id]));
  const permissionId = new Map(permissionRows.map((p) => [p.code, p.id]));
  for (const role of catalog.ROLES) {
    for (const code of catalog.ROLE_PERMISSIONS[role.code]) {
      await prisma.rolePermission.upsert({
        where: {
          roleId_permissionId: {
            roleId: roleId.get(role.code)!,
            permissionId: permissionId.get(code)!,
          },
        },
        update: {},
        create: { roleId: roleId.get(role.code)!, permissionId: permissionId.get(code)! },
      });
    }
  }

  fx.adminUser = await makeUser("admin", "ADMIN");
  adminActor = await actorFor(fx.adminUser);

  fx.districtA = "SecAudit Alpha District";
  fx.districtB = "SecAudit Beta District";
  fx.whA = await makeWarehouse("SecAlpha", "WH-ZSEC-01", fx.districtA);
  fx.whB = await makeWarehouse("SecBeta", "WH-ZSEC-02", fx.districtB);

  const serviceCode = `SEC${RUN.slice(-6)}`.toUpperCase();
  const service = await prisma.shippingService.create({
    data: { code: serviceCode, name: "Standard (secaudit test)", estimatedDaysMin: 1, estimatedDaysMax: 3 },
  });
  await prisma.pricingRule.create({
    data: {
      shippingServiceId: service.id,
      baseRatePaisa: BigInt(15000),
      perKgRatePaisa: BigInt(5000),
      volumetricDivisor: 5000,
      createdById: fx.adminUser,
    },
  });

  const vendor = await vendorsSvc.createVendor(adminActor as never, {
    businessName: `SecAudit Vendor ${RUN}`,
    contactName: "Vendor Contact",
    email: email("vendor"),
    phone: phone(11),
    billingPreference: "COD_OFFSET",
    creditLimitPaisa: null,
    registrationNumber: null,
  });
  await vendorsSvc.setVendorVerificationStatus(adminActor as never, vendor.id, {
    target: "UNDER_REVIEW",
    notes: null,
  });
  await vendorsSvc.setVendorVerificationStatus(adminActor as never, vendor.id, {
    target: "APPROVED",
    notes: null,
  });

  const booking = await bookingsSvc.createBooking(adminActor as never, {
    vendorId: vendor.id,
    sender: { name: "Walk-in Sender", phone: phone(42), email: null },
    recipient: {
      name: "Recipient One",
      phone: phone(101),
      addressLine: "Lakeside 6",
      city: "Pokhara",
      district: fx.districtB,
      province: "Gandaki",
    },
    pickup: { method: "WAREHOUSE_DROPOFF" as const, originWarehouseId: fx.whA },
    shippingServiceCode: serviceCode,
    paymentMethod: "CASH" as const,
    codAmountPaisa: "0",
    items: [{ description: "Box of goods", quantity: 1, weightKg: 1.2 }],
  });
  fx.bookingId = booking.id;
  fx.orderNumber = booking.orderNumber;
  const pkg = booking.shipments.flatMap((s) => s.packages)[0];
  fx.packageId = pkg.id;
  fx.trackingId = pkg.trackingId;

  // Warehouse actors at whA (the booking's origin).
  fx.waUser = await makeUser("wa", "WAREHOUSE_ADMIN");
  await addMembership(fx.waUser, fx.whA, "WAREHOUSE_ADMIN");
  waActor = await actorFor(fx.waUser);

  fx.staffUser = await makeUser("staff", "WAREHOUSE_STAFF");
  await addMembership(fx.staffUser, fx.whA, "WAREHOUSE_STAFF");
  staffActor = await actorFor(fx.staffUser);

  // Rider with home-warehouse membership at whA + Driver profile.
  fx.riderUser = await makeUser("rider", "RIDER");
  await addMembership(fx.riderUser, fx.whA, "RIDER");
  const riderDriver = await prisma.driver.create({
    data: {
      userId: fx.riderUser,
      homeWarehouseId: fx.whA,
      licenseNumber: `LIC-${RUN}-1`,
      licenseExpiry: new Date(Date.now() + 365 * 24 * 3600 * 1000),
    },
  });
  fx.riderDriver = riderDriver.id;
  riderActor = await actorFor(fx.riderUser);

  // A second rider whose batch at whA the first rider must not read.
  fx.rider2User = await makeUser("rider2", "RIDER");
  await addMembership(fx.rider2User, fx.whA, "RIDER");
  const rider2Driver = await prisma.driver.create({
    data: {
      userId: fx.rider2User,
      homeWarehouseId: fx.whA,
      licenseNumber: `LIC-${RUN}-2`,
      licenseExpiry: new Date(Date.now() + 365 * 24 * 3600 * 1000),
    },
  });

  const batchDate = new Date();
  const ownBatch = await prisma.deliveryBatch.create({
    data: { riderId: riderDriver.id, warehouseId: fx.whA, batchDate, createdById: fx.adminUser },
  });
  fx.ownBatchId = ownBatch.id;
  const otherBatch = await prisma.deliveryBatch.create({
    data: { riderId: rider2Driver.id, warehouseId: fx.whA, batchDate, createdById: fx.adminUser },
  });
  fx.otherBatchId = otherBatch.id;

  fx.financeUser = await makeUser("finance", "FINANCE");
  financeActor = await actorFor(fx.financeUser);
  fx.supportUser = await makeUser("support", "SUPPORT");
  supportActor = await actorFor(fx.supportUser);
}, 180_000);

describe("H-S1 rider membership is not warehouse read scope", () => {
  it("rider cannot list or read warehouse bookings", async () => {
    await expect(bookingsSvc.listBookings(riderActor as never, {})).rejects.toThrow();
    await expect(bookingsSvc.getBooking(riderActor as never, fx.bookingId)).rejects.toThrow();
  });

  it("rider cannot list or read warehouse packages", async () => {
    await expect(packagesSvc.listPackages(riderActor as never, {})).rejects.toThrow();
    await expect(packagesSvc.getPackage(riderActor as never, fx.packageId)).rejects.toThrow();
  });

  it("warehouse admin and staff still read bookings/packages at their warehouse", async () => {
    for (const actor of [waActor, staffActor]) {
      const bookings = await bookingsSvc.listBookings(actor as never, {
        search: fx.orderNumber,
      });
      expect(bookings.bookings.map((b) => b.id)).toContain(fx.bookingId);
      await expect(bookingsSvc.getBooking(actor as never, fx.bookingId)).resolves.toBeTruthy();
      const packages = await packagesSvc.listPackages(actor as never, {
        search: fx.trackingId,
      });
      expect(packages.packages.map((p) => p.id)).toContain(fx.packageId);
      await expect(packagesSvc.getPackage(actor as never, fx.packageId)).resolves.toBeTruthy();
    }
  });

  it("rider sees only their own batch; warehouse admin/staff see the warehouse's batches", async () => {
    const riderBatches = await deliveriesSvc.listDeliveryBatches(riderActor as never, {
      pageSize: 100,
    });
    const riderIds = riderBatches.items.map((b) => b.id);
    expect(riderIds).toContain(fx.ownBatchId);
    expect(riderIds).not.toContain(fx.otherBatchId);
    await expect(
      deliveriesSvc.getDeliveryBatch(riderActor as never, fx.ownBatchId),
    ).resolves.toBeTruthy();
    await expect(
      deliveriesSvc.getDeliveryBatch(riderActor as never, fx.otherBatchId),
    ).rejects.toThrow();
    const riderOwn = await deliveriesSvc.listRiderBatches(riderActor as never);
    expect(riderOwn.map((b) => b.id)).toContain(fx.ownBatchId);

    for (const actor of [waActor, staffActor]) {
      const batches = await deliveriesSvc.listDeliveryBatches(actor as never, {
        warehouseId: fx.whA,
        pageSize: 100,
      });
      const ids = batches.items.map((b) => b.id);
      expect(ids).toContain(fx.ownBatchId);
      expect(ids).toContain(fx.otherBatchId);
      await expect(
        deliveriesSvc.getDeliveryBatch(actor as never, fx.otherBatchId),
      ).resolves.toBeTruthy();
    }
  });
});

describe("H-S2 isUnscoped is SA/AD only", () => {
  it("finance/support are not unscoped; admin is; warehouse admin is not", () => {
    expect(shared.isUnscoped(financeActor as never)).toBe(false);
    expect(shared.isUnscoped(supportActor as never)).toBe(false);
    expect(shared.isUnscoped(waActor as never)).toBe(false);
    expect(shared.isUnscoped(adminActor as never)).toBe(true);
  });

  it("finance/support cannot list or read delivery batches", async () => {
    for (const actor of [financeActor, supportActor]) {
      await expect(deliveriesSvc.listDeliveryBatches(actor as never, {})).rejects.toThrow();
      await expect(
        deliveriesSvc.getDeliveryBatch(actor as never, fx.ownBatchId),
      ).rejects.toThrow();
    }
  });

  it("finance/support keep their explicit booking.read_all", async () => {
    for (const actor of [financeActor, supportActor]) {
      const bookings = await bookingsSvc.listBookings(actor as never, {
        search: fx.orderNumber,
      });
      expect(bookings.bookings.map((b) => b.id)).toContain(fx.bookingId);
    }
  });
});

describe("M-S2 MFA-pending password change + enrolment throttle", () => {
  it("MFA-pending session cannot change password; mustChangePassword flow still can", async () => {
    const userId = await makeUser("pwchange", "ADMIN");
    const pendingActor = await actorFor(userId, { mfaPending: true });
    await expect(
      usersSvc.changePassword(
        pendingActor as never,
        { currentPassword: PASSWORD, newPassword: "NewPassword#2026" },
        null,
      ),
    ).rejects.toThrow(/MFA verification required/);

    // Forced set-password precedes MFA in the guards — preserved.
    await prisma.user.update({ where: { id: userId }, data: { mustChangePassword: true } });
    const flaggedActor = await actorFor(userId, { mfaPending: true });
    await expect(
      usersSvc.changePassword(
        flaggedActor as never,
        { currentPassword: PASSWORD, newPassword: "NewPassword#2026" },
        null,
      ),
    ).resolves.toEqual({ changed: true });
  });

  it("enrolment confirmation throttles after 5 failures, even for the correct code", async () => {
    const userId = await makeUser("enrol", "ADMIN");
    const actor = await actorFor(userId);
    const start = await mfaSvc.beginMfaEnrolment(actor as never);
    const wrong = ["000000", "111111", "222222", "333333", "444444", "555555"].find(
      (code) => totpLib.verifyTotp(start.secretBase32, code) === null,
    )!;
    for (let i = 0; i < 5; i++) {
      await expect(mfaSvc.confirmMfaEnrolment(actor as never, wrong)).rejects.toThrow(
        /not accepted/,
      );
    }
    await expect(
      mfaSvc.confirmMfaEnrolment(actor as never, totpLib.totp(start.secretBase32)),
    ).rejects.toThrow(/Too many incorrect codes/);
    const user = await prisma.user.findUnique({ where: { id: userId } });
    expect(user!.mfaEnabled).toBe(false);
    expect(
      await prisma.loginAttempt.count({
        where: { userId, reason: "mfa_enrolment_failed", success: false },
      }),
    ).toBe(5);
  });
});

describe("M-S6 OTP plaintext scrubbed on supersede and delivery", () => {
  it("regenerate scrubs the old code; delivery scrubs the live code", async () => {
    await prisma.package.update({
      where: { id: fx.packageId },
      data: { operationalStatus: "OUT_FOR_DELIVERY", currentWarehouseId: fx.whA },
    });
    const assignment = await prisma.deliveryAssignment.create({
      data: {
        packageId: fx.packageId,
        driverId: fx.riderDriver,
        batchId: fx.ownBatchId,
        kind: "DELIVERY",
        status: "IN_PROGRESS",
        assignedById: fx.adminUser,
        otpCodeHash: await hash("123456", 10),
        otpGeneratedAt: new Date(),
        otpExpiresAt: new Date(Date.now() + 3600 * 1000),
      },
    });
    const oldNote = await prisma.notification.create({
      data: {
        recipientPhone: phone(101),
        category: "DELIVERY_OTP",
        channel: "TRACKING",
        title: `Delivery code for ${fx.trackingId}`,
        body: `Your BLA delivery code for package ${fx.trackingId} is 123456. Share it with the rider only when your package is at your door.`,
        entityType: "DeliveryAssignment",
        entityId: assignment.id,
        payload: { otpCode: "123456", trackingId: fx.trackingId },
      },
    });

    await deliveriesSvc.regenerateOtp(riderActor as never, assignment.id);
    const scrubbed = await prisma.notification.findUnique({ where: { id: oldNote.id } });
    expect(scrubbed!.body).not.toContain("123456");
    expect(JSON.stringify(scrubbed!.payload)).not.toContain("123456");

    const liveNote = await prisma.notification.findFirst({
      where: {
        category: "DELIVERY_OTP",
        entityType: "DeliveryAssignment",
        entityId: assignment.id,
        channel: "TRACKING",
      },
      orderBy: { createdAt: "desc" },
    });
    const liveCode = (liveNote!.payload as { otpCode: string }).otpCode;
    expect(liveCode).toMatch(/^\d{6}$/);

    await deliveriesSvc.confirmDelivery(riderActor as never, assignment.id, {
      receivedByName: "Recipient One",
      otpCode: liveCode,
    });
    const afterDelivery = await prisma.notification.findUnique({
      where: { id: liveNote!.id },
    });
    expect(afterDelivery!.body).not.toContain(liveCode);
    expect(JSON.stringify(afterDelivery!.payload)).not.toContain(liveCode);
  });
});
