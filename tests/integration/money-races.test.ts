import { readFileSync } from "node:fs";
import { join } from "node:path";

import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

/**
 * Money-race regressions (fix team A, 2026-12-16) against the
 * local bla_test database. Fixture journey mirrors
 * tests/integration/phase7-finance-fixes.test.ts.
 *
 *  1a Settlement approve/pay vs credit-note approve covering the
 *     same invoice: common invoice row lock + coverage re-check
 *     under it (and the credit bound nets out APPROVED-settlement
 *     reservations), so the invoice can never be covered past its
 *     total — sequentially or racing.
 *  1b COD write-off vs remittance verify/resolve double relief:
 *     write-offs are refused until the verified amount is final
 *     (VERIFIED or CLOSED/ACCEPTED_COUNTED), both sides serialize
 *     on the collection row, and the shortfall tail can be
 *     forgiven exactly once.
 *  6  Settlement four-eyes: preparer ≠ approver and preparer ≠
 *     payer while another eligible user exists; the approver may
 *     pay. The sole-Super-Admin / sole-payer exception (loud
 *     audit) cannot trigger against the shared bla_test database,
 *     where eligible approvers/payers from prior suites always
 *     exist — it is documented in settlements.ts and deliberately
 *     not exercised by mutating other suites' users.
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
const RUN_NUM = String(Math.floor(Math.random() * 90000) + 10000);
const email = (label: string) => `mr-${label}-${RUN}@bla.test`;
const phone = (n: number) =>
  `97798${String(n % 1000).padStart(3, "0")}${RUN_NUM}`.slice(0, 13);
const RECIPIENT_PHONE = phone(101);
const TODAY = new Date().toISOString().slice(0, 10);

let prisma: import("@prisma/client").PrismaClient;
let bookingsSvc: typeof import("@/server/services/bookings");
let vendorsSvc: typeof import("@/server/services/vendors");
let inventorySvc: typeof import("@/server/services/inventory");
let transfersSvc: typeof import("@/server/services/transfers");
let tripsSvc: typeof import("@/server/services/trips");
let driversSvc: typeof import("@/server/services/drivers");
let vehiclesSvc: typeof import("@/server/services/vehicles");
let deliveriesSvc: typeof import("@/server/services/deliveries");
let invoicesSvc: typeof import("@/server/services/invoices");
let remittancesSvc: typeof import("@/server/services/cod-remittances");
let settlementsSvc: typeof import("@/server/services/settlements");
let adjustmentsSvc: typeof import("@/server/services/finance-adjustments");
let errors: typeof import("@/lib/errors");
let catalog: typeof import("@/lib/permissions/catalog");
let financeDomain: typeof import("@/lib/finance/domain");

const fx: Record<string, string> = {};
let adminActor: Awaited<ReturnType<typeof actorFor>>;
let financeActor: Awaited<ReturnType<typeof actorFor>>;
let superAdminActor: Awaited<ReturnType<typeof actorFor>>;
let waAActor: Awaited<ReturnType<typeof actorFor>>;
let staffAActor: Awaited<ReturnType<typeof actorFor>>;
let waBActor: Awaited<ReturnType<typeof actorFor>>;
let linehaulActor: Awaited<ReturnType<typeof actorFor>>;
let serviceCode: string;

/** Mirror of getActorContext (permissions.ts) incl. the driver link. */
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
  const [vendorLink, customerProfile, driverProfile] = await Promise.all([
    prisma.vendorUser.findFirst({
      where: { userId: user.id, isActive: true, vendor: { isActive: true } },
      orderBy: { createdAt: "asc" },
    }),
    prisma.customer.findUnique({ where: { userId: user.id } }),
    prisma.driver.findUnique({ where: { userId: user.id }, select: { id: true } }),
  ]);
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
    vendorId: vendorLink?.vendorId ?? null,
    vendorRole: vendorLink?.vendorRole ?? null,
    driverId: driverProfile?.id ?? null,
    customerId: customerProfile?.id ?? null,
    landingPath: catalog.landingPathForRoles(roles as never[]),
  };
}

async function makeUser(label: string, roleCode: string): Promise<string> {
  const { hash } = await import("bcryptjs");
  const user = await prisma.user.create({
    data: {
      email: email(label),
      fullName: `MR ${label}`,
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

const ZONE_DEFS = [
  { code: "ZONE-REC", name: "Receiving", kind: "RECEIVING" },
  { code: "ZONE-INS", name: "Inspection", kind: "INSPECTION" },
  { code: "ZONE-STO", name: "Storage", kind: "STORAGE" },
  { code: "ZONE-DSP", name: "Dispatch", kind: "DISPATCH" },
  { code: "ZONE-DMG", name: "Damaged / Quarantine", kind: "DAMAGED" },
  { code: "ZONE-RET", name: "Returns", kind: "RETURNS" },
] as const;

async function ensureWarehouse(
  code: string,
  name: string,
  district: string,
): Promise<{ id: string; locations: Record<string, string> }> {
  const existing = await prisma.warehouse.findUnique({ where: { code } });
  const warehouse =
    existing ??
    (await prisma.warehouse.create({
      data: {
        code,
        name,
        type: "REGIONAL",
        status: "ACTIVE",
        district,
        city: name,
        province: "Bagmati",
        country: "Nepal",
      },
    }));
  if (warehouse.status !== "ACTIVE") {
    await prisma.warehouse.update({ where: { id: warehouse.id }, data: { status: "ACTIVE" } });
  }
  await prisma.serviceArea.upsert({
    where: { district_name: { district, name: `${name} Area (shared)` } },
    update: { servingWarehouseId: warehouse.id, isActive: true },
    create: {
      name: `${name} Area (shared)`,
      district,
      city: name,
      province: "Bagmati",
      servingWarehouseId: warehouse.id,
    },
  });
  const locations: Record<string, string> = {};
  for (const def of ZONE_DEFS) {
    const zone = await prisma.warehouseZone.upsert({
      where: { warehouseId_code: { warehouseId: warehouse.id, code: def.code } },
      update: { isActive: true },
      create: { warehouseId: warehouse.id, code: def.code, name: def.name, kind: def.kind },
    });
    const location =
      (await prisma.storageLocation.findUnique({
        where: { fullCode: `${code}/${def.code}/R1` },
      })) ??
      (await prisma.storageLocation.create({
        data: { zoneId: zone.id, rack: "R1", fullCode: `${code}/${def.code}/R1` },
      }));
    locations[def.kind] = location.id;
  }
  return { id: warehouse.id, locations };
}

async function recipientOtp(assignmentId: string): Promise<string> {
  const note = await prisma.notification.findFirst({
    where: {
      category: "DELIVERY_OTP",
      channel: "TRACKING",
      entityType: "DeliveryAssignment",
      entityId: assignmentId,
    },
    orderBy: { createdAt: "desc" },
  });
  const payload = note?.payload as { otpCode?: string } | null;
  if (!payload?.otpCode) throw new Error(`No recipient OTP notification for ${assignmentId}`);
  return payload.otpCode;
}

async function makeVendor(label: string): Promise<{ vendorId: string; ownerUserId: string }> {
  const vendor = await vendorsSvc.createVendor(adminActor, {
    businessName: `MR Vendor ${label} ${RUN}`,
    contactName: "MR Contact",
    email: email(`vendor-${label}`),
    phone: phone(11),
    billingPreference: "COD_OFFSET",
    creditLimitPaisa: null,
    registrationNumber: null,
  });
  await vendorsSvc.setVendorVerificationStatus(adminActor, vendor.id, {
    target: "UNDER_REVIEW",
    notes: null,
  });
  await vendorsSvc.setVendorVerificationStatus(adminActor, vendor.id, {
    target: "APPROVED",
    notes: null,
  });
  const ownerUserId = await makeUser(`vendorOwner-${label}`, "VENDOR");
  await prisma.vendorUser.create({
    data: {
      userId: ownerUserId,
      vendorId: vendor.id,
      vendorRole: "OWNER",
      isActive: true,
      invitedById: fx.adminUser,
    },
  });
  return { vendorId: vendor.id, ownerUserId };
}

/** Dedicated rider per test: ledger-owed assertions are absolute. */
async function makeRider(label: string) {
  const userId = await makeUser(`rider-${label}`, "RIDER");
  const profile = await driversSvc.createDriverProfile(adminActor, {
    userId,
    homeWarehouseId: fx.whB,
    licenseNumber: `LIC-MR-${label}-${RUN}`,
    licenseCategory: "A",
    licenseExpiry: "2030-01-01",
    capabilities: ["DELIVERY", "PICKUP"],
  });
  return { userId, profileId: profile.id, actor: await actorFor(userId) };
}

async function bookOne(vendorId: string, codAmountPaisa = "0") {
  const booking = await bookingsSvc.createBooking(adminActor, {
    vendorId,
    sender: { name: "MR Sender", phone: phone(42), email: null },
    recipient: {
      name: "MR Recipient",
      phone: RECIPIENT_PHONE,
      addressLine: "Lakeside Street 1",
      city: "Town",
      district: fx.districtB,
      province: "Bagmati",
    },
    pickup: { method: "WAREHOUSE_DROPOFF" as const, originWarehouseId: fx.whA },
    shippingServiceCode: serviceCode,
    paymentMethod: "CASH" as const,
    codAmountPaisa,
    items: [{ description: "Parcel", quantity: 1, weightKg: 1.0 }],
  });
  const shipment = booking.shipments[0];
  const pkg = shipment.packages[0];
  return { packageId: pkg.id, trackingId: pkg.trackingId, shipmentId: shipment.id };
}

async function atDestination(vendorId: string, codAmountPaisa = "0") {
  const { packageId, trackingId, shipmentId } = await bookOne(vendorId, codAmountPaisa);
  await inventorySvc.receivePackage(staffAActor, { warehouseId: fx.whA, trackingId });
  await inventorySvc.moveToInspection(staffAActor, packageId);
  await inventorySvc.startInspection(staffAActor, packageId);
  await inventorySvc.recordInspection(staffAActor, {
    packageId,
    condition: "GOOD",
    actualWeightKg: 2,
  });
  await inventorySvc.putAwayPackage(staffAActor, packageId, fx.locStoA);
  await inventorySvc.markReadyForDispatch(staffAActor, packageId);

  const transfer = await transfersSvc.createTransfer(waAActor, {
    originWarehouseId: fx.whA,
    destinationWarehouseId: fx.whB,
  });
  const added = await transfersSvc.addTransferItems(waAActor, transfer.id, [packageId]);
  expect(added.rejected).toEqual([]);
  await transfersSvc.generateManifest(waAActor, transfer.id);
  const crewed = await transfersSvc.assignTransferCrew(waAActor, {
    transferId: transfer.id,
    driverId: fx.linehaulProfile,
    vehicleId: fx.vehicle,
  });
  const loaded = await transfersSvc.loadTransferPackage(waAActor, transfer.id, {
    trackingId,
    idempotencyKey: `mr-load-${RUN}-${trackingId}`,
  });
  expect(loaded.allLoaded).toBe(true);
  const dispatched = await transfersSvc.dispatchTransfer(waAActor, transfer.id);
  const tripId = dispatched.tripId ?? crewed.tripId!;
  await tripsSvc.departTrip(linehaulActor, tripId);
  await tripsSvc.arriveTrip(linehaulActor, tripId);
  const scan = await transfersSvc.scanDestinationPackage(waBActor, transfer.id, {
    trackingId,
    idempotencyKey: `mr-unload-${RUN}-${trackingId}`,
  });
  expect(scan.kind).toBe("RECEIVED_SCAN");
  await transfersSvc.completePackageReceiving(waBActor, transfer.id, {
    packageId,
    condition: "GOOD",
  });
  await transfersSvc.finishReceiving(waBActor, transfer.id);
  await transfersSvc.reconcileTransfer(waBActor, transfer.id);
  await transfersSvc.closeTransfer(waBActor, transfer.id);
  const pkg = await prisma.package.findUniqueOrThrow({ where: { id: packageId } });
  expect(pkg.operationalStatus).toBe("RECEIVED_AT_DESTINATION");
  return { packageId, trackingId, shipmentId };
}

async function deliverCod(
  vendorId: string,
  codAmountPaisa: string,
  riderUserId: string,
  riderActor: Awaited<ReturnType<typeof actorFor>>,
) {
  const parcel = await atDestination(vendorId, codAmountPaisa);
  const batch = await deliveriesSvc.createDeliveryBatch(waBActor, {
    warehouseId: fx.whB,
    riderUserId,
    batchDate: TODAY,
    kind: "DELIVERY",
  });
  const added = await deliveriesSvc.addBatchPackages(waBActor, batch.id, {
    packageIds: [parcel.packageId],
  });
  expect(added.rejected).toEqual([]);
  const pickup = await deliveriesSvc.confirmPickup(riderActor, batch.id, {
    trackingIds: [parcel.trackingId],
  });
  expect(pickup.failed).toEqual([]);
  const delivered = await deliveriesSvc.confirmDelivery(riderActor, added.added[0].id, {
    receivedByName: "MR Recipient",
    relationshipToRecipient: "Self",
    otpCode: await recipientOtp(added.added[0].id),
    codCollectedPaisa: codAmountPaisa,
  });
  expect(delivered.cod?.status).toBe("MATCHED");
  const collection = await prisma.deliveryCodCollection.findUniqueOrThrow({
    where: { packageId: parcel.packageId },
  });
  return { ...parcel, collectionId: collection.id };
}

/** Vendor with verified COD + an open shipping-charge invoice,
 * ready for settlement preparation. */
async function settlementReady(label: string, cod: bigint) {
  const { vendorId } = await makeVendor(label);
  const rider = await makeRider(label);
  const delivered = await deliverCod(vendorId, cod.toString(), rider.userId, rider.actor);
  const invoice = await invoicesSvc.generateVendorInvoice(financeActor, { vendorId });
  expect(invoice).not.toBeNull();
  const remittance = await remittancesSvc.submitRemittance(rider.actor, {
    collectionIds: [delivered.collectionId],
    declaredAmountPaisa: cod.toString(),
    method: "CASH",
  });
  await remittancesSvc.verifyRemittance(financeActor, remittance.id, {
    countedAmountPaisa: cod.toString(),
  });
  return {
    vendorId,
    rider,
    collectionId: delivered.collectionId,
    invoiceId: invoice!.id,
    invoiceTotal: BigInt(invoice!.totalPaisa),
  };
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
  bookingsSvc = await import("@/server/services/bookings");
  vendorsSvc = await import("@/server/services/vendors");
  inventorySvc = await import("@/server/services/inventory");
  transfersSvc = await import("@/server/services/transfers");
  tripsSvc = await import("@/server/services/trips");
  driversSvc = await import("@/server/services/drivers");
  vehiclesSvc = await import("@/server/services/vehicles");
  deliveriesSvc = await import("@/server/services/deliveries");
  invoicesSvc = await import("@/server/services/invoices");
  remittancesSvc = await import("@/server/services/cod-remittances");
  settlementsSvc = await import("@/server/services/settlements");
  adjustmentsSvc = await import("@/server/services/finance-adjustments");
  errors = await import("@/lib/errors");
  catalog = await import("@/lib/permissions/catalog");
  financeDomain = await import("@/lib/finance/domain");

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
  for (const account of financeDomain.COMPANY_ACCOUNTS) {
    await prisma.financialAccount.upsert({
      where: { code: account.code },
      update: { name: account.name, kind: account.kind },
      create: { code: account.code, name: account.name, kind: account.kind, ownerType: "COMPANY" },
    });
  }

  fx.adminUser = await makeUser("admin", "ADMIN");
  adminActor = await actorFor(fx.adminUser);
  fx.financeUser = await makeUser("finance", "FINANCE");
  financeActor = await actorFor(fx.financeUser);
  fx.superAdminUser = await makeUser("superadmin", "SUPER_ADMIN");
  superAdminActor = await actorFor(fx.superAdminUser);

  fx.districtA = "MR Alpha District";
  fx.districtB = "MR Beta District";
  const a = await ensureWarehouse("WH-ZMR-01", "MR Alpha (shared fixture)", fx.districtA);
  fx.whA = a.id;
  fx.locStoA = a.locations.STORAGE;
  const b = await ensureWarehouse("WH-ZMR-02", "MR Beta (shared fixture)", fx.districtB);
  fx.whB = b.id;

  serviceCode = `MRSTD${RUN.slice(-5)}`.toUpperCase();
  const service = await prisma.shippingService.create({
    data: { code: serviceCode, name: "MR Standard (test)", estimatedDaysMin: 1, estimatedDaysMax: 3 },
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

  fx.waA = await makeUser("waA", "WAREHOUSE_ADMIN");
  await addMembership(fx.waA, fx.whA, "WAREHOUSE_ADMIN");
  fx.staffA = await makeUser("staffA", "WAREHOUSE_STAFF");
  await addMembership(fx.staffA, fx.whA, "WAREHOUSE_STAFF");
  fx.waB = await makeUser("waB", "WAREHOUSE_ADMIN");
  await addMembership(fx.waB, fx.whB, "WAREHOUSE_ADMIN");
  waAActor = await actorFor(fx.waA);
  staffAActor = await actorFor(fx.staffA);
  waBActor = await actorFor(fx.waB);

  fx.linehaulUser = await makeUser("linehaul", "LINEHAUL_DRIVER");
  const linehaul = await driversSvc.createDriverProfile(adminActor, {
    userId: fx.linehaulUser,
    homeWarehouseId: fx.whA,
    licenseNumber: `LIC-MR-LH-${RUN}`,
    licenseCategory: "C",
    licenseExpiry: "2030-01-01",
    capabilities: ["LINEHAUL"],
  });
  fx.linehaulProfile = linehaul.id;
  linehaulActor = await actorFor(fx.linehaulUser);
  const vehicle = await vehiclesSvc.createVehicle(adminActor, {
    registration: `MR TRK ${RUN.slice(-6)}`.toUpperCase(),
    type: "TRUCK",
    capacityKg: 5000,
    homeWarehouseId: fx.whA,
    insuranceExpiry: "2027-06-01",
    registrationExpiry: "2027-06-01",
  });
  fx.vehicle = vehicle.id;
  // Journey-heavy setup (bcrypt users, catalog upserts) — the
  // global 60s hook timeout is not enough under parallel-suite
  // load on this VM.
}, 300000);

describe("Money races (1a / 1b / four-eyes)", { timeout: 180000 }, () => {
  it("1a: credit note cannot cover an APPROVED settlement's invoice — sequential, then racing pay", async () => {
    const ready = await settlementReady("1APAY", BigInt(500000));
    const prepared = await settlementsSvc.prepareSettlement(financeActor, {
      vendorId: ready.vendorId,
    });
    await settlementsSvc.approveSettlement(adminActor, prepared.id);

    const credit = await adjustmentsSvc.createAdjustment(financeActor, {
      targetType: "INVOICE",
      targetId: ready.invoiceId,
      amountPaisa: ready.invoiceTotal.toString(),
      reason: "Full credit note racing the settlement payout",
    });

    // Sequential: the APPROVED settlement's reservation already
    // covers the invoice, so the credit bound is zero.
    await expect(
      adjustmentsSvc.approveAdjustment(superAdminActor, credit.id),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);

    // Concurrent: pay (super admin; preparer was finance) races
    // the same credit-note approval. Exactly one may cover the
    // invoice, and it must be the settlement.
    const [payResult, creditResult] = await Promise.allSettled([
      settlementsSvc.paySettlement(superAdminActor, prepared.id, {
        method: "BANK_TRANSFER",
        transactionRef: `MR-1A-${RUN}`,
      }),
      adjustmentsSvc.approveAdjustment(superAdminActor, credit.id),
    ]);
    expect(payResult.status).toBe("fulfilled");
    expect(creditResult.status).toBe("rejected");

    const detail = await invoicesSvc.getInvoice(financeActor, ready.invoiceId);
    expect(detail.status).toBe("PAID");
    expect(BigInt(detail.settlementCoveragePaisa)).toBe(ready.invoiceTotal);
    expect(BigInt(detail.adjustmentCreditsPaisa)).toBe(BigInt(0));
    const creditRow = await prisma.financialAdjustment.findUniqueOrThrow({
      where: { id: credit.id },
    });
    expect(creditRow.status).toBe("REQUESTED");
  });

  it("1a: settlement approve racing credit-note approve on a PENDING settlement — exactly one covers", async () => {
    const ready = await settlementReady("1AAPPR", BigInt(500000));
    const prepared = await settlementsSvc.prepareSettlement(financeActor, {
      vendorId: ready.vendorId,
    });
    const credit = await adjustmentsSvc.createAdjustment(financeActor, {
      targetType: "INVOICE",
      targetId: ready.invoiceId,
      amountPaisa: ready.invoiceTotal.toString(),
      reason: "Full credit note racing settlement approval",
    });

    const [approveResult, creditResult] = await Promise.allSettled([
      settlementsSvc.approveSettlement(adminActor, prepared.id),
      adjustmentsSvc.approveAdjustment(superAdminActor, credit.id),
    ]);
    const fulfilled = [approveResult, creditResult].filter((r) => r.status === "fulfilled");
    expect(fulfilled).toHaveLength(1);

    const detail = await invoicesSvc.getInvoice(financeActor, ready.invoiceId);
    const covered =
      BigInt(detail.settlementCoveragePaisa) + BigInt(detail.adjustmentCreditsPaisa);
    expect(covered).toBeLessThanOrEqual(ready.invoiceTotal);

    if (creditResult.status === "fulfilled") {
      // Credit won: the settlement can no longer be approved over
      // the covered invoice (coverage re-check under the lock).
      expect(BigInt(detail.adjustmentCreditsPaisa)).toBe(ready.invoiceTotal);
      await expect(
        settlementsSvc.approveSettlement(adminActor, prepared.id),
      ).rejects.toBeInstanceOf(errors.ConflictError);
    } else {
      // Settlement won: its reservation now blocks the credit note.
      await expect(
        adjustmentsSvc.approveAdjustment(superAdminActor, credit.id),
      ).rejects.toBeInstanceOf(errors.DomainValidationError);
    }
  });

  it("1b: write-off refused before resolution, tail forgiven exactly once after", async () => {
    const cod = BigInt(500000);
    const counted = BigInt(450000);
    const tail = cod - counted;
    const { vendorId } = await makeVendor("1BSEQ");
    const rider = await makeRider("1BSEQ");
    const delivered = await deliverCod(vendorId, cod.toString(), rider.userId, rider.actor);

    // No remittance yet: the collection journal has not posted.
    await expect(
      adjustmentsSvc.createAdjustment(financeActor, {
        targetType: "COD_COLLECTION",
        targetId: delivered.collectionId,
        amountPaisa: tail.toString(),
        reason: "Write off before any remittance exists",
      }),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);

    const remittance = await remittancesSvc.submitRemittance(rider.actor, {
      collectionIds: [delivered.collectionId],
      declaredAmountPaisa: cod.toString(),
      method: "CASH",
    });
    const parked = await remittancesSvc.verifyRemittance(financeActor, remittance.id, {
      countedAmountPaisa: counted.toString(),
    });
    expect(parked.status).toBe("DISCREPANCY");

    // DISCREPANCY: creation refused, and a planted REQUESTED
    // write-off (pre-guard row) cannot be approved either — the
    // verified amount is not final, so forgiving now and then
    // resolving would credit the rider twice.
    await expect(
      adjustmentsSvc.createAdjustment(financeActor, {
        targetType: "COD_COLLECTION",
        targetId: delivered.collectionId,
        amountPaisa: tail.toString(),
        reason: "Write off while discrepancy is unresolved",
      }),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);
    const planted = await prisma.financialAdjustment.create({
      data: {
        targetType: "COD_COLLECTION",
        targetId: delivered.collectionId,
        amountPaisa: cod,
        reason: "Planted pre-guard write-off of the full collection",
        createdById: fx.financeUser,
      },
    });
    await expect(
      adjustmentsSvc.approveAdjustment(superAdminActor, planted.id),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);

    const resolved = await remittancesSvc.resolveRemittance(financeActor, remittance.id, {
      resolution: "ACCEPTED_COUNTED",
      note: "Short count accepted; tail stays on the rider.",
    });
    expect(resolved.status).toBe("CLOSED");
    let position = await remittancesSvc.getRiderCodPosition(rider.actor);
    expect(BigInt(position.ledgerOwedPaisa)).toBe(tail);

    // The planted full-collection write-off still exceeds the
    // final tail bound.
    await expect(
      adjustmentsSvc.approveAdjustment(superAdminActor, planted.id),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);

    // The tail itself is forgiven exactly once.
    const writeOff = await adjustmentsSvc.createAdjustment(financeActor, {
      targetType: "COD_COLLECTION",
      targetId: delivered.collectionId,
      amountPaisa: tail.toString(),
      reason: "Forgive the accepted-counted shortfall tail",
    });
    const applied = await adjustmentsSvc.approveAdjustment(superAdminActor, writeOff.id);
    expect(applied.status).toBe("APPLIED");
    position = await remittancesSvc.getRiderCodPosition(rider.actor);
    expect(BigInt(position.ledgerOwedPaisa)).toBe(BigInt(0));

    // Second relief refused: nothing is left to forgive.
    await expect(
      adjustmentsSvc.createAdjustment(financeActor, {
        targetType: "COD_COLLECTION",
        targetId: delivered.collectionId,
        amountPaisa: tail.toString(),
        reason: "Second write-off of the same tail",
      }),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);
  });

  it("1b: resolve racing a planted full write-off approval — resolve wins, rider credited once", async () => {
    const cod = BigInt(500000);
    const counted = BigInt(450000);
    const tail = cod - counted;
    const { vendorId } = await makeVendor("1BRACE");
    const rider = await makeRider("1BRACE");
    const delivered = await deliverCod(vendorId, cod.toString(), rider.userId, rider.actor);
    const remittance = await remittancesSvc.submitRemittance(rider.actor, {
      collectionIds: [delivered.collectionId],
      declaredAmountPaisa: cod.toString(),
      method: "CASH",
    });
    await remittancesSvc.verifyRemittance(financeActor, remittance.id, {
      countedAmountPaisa: counted.toString(),
    });
    const planted = await prisma.financialAdjustment.create({
      data: {
        targetType: "COD_COLLECTION",
        targetId: delivered.collectionId,
        amountPaisa: cod,
        reason: "Planted write-off racing the resolution",
        createdById: fx.financeUser,
      },
    });

    const [resolveResult, writeOffResult] = await Promise.allSettled([
      remittancesSvc.resolveRemittance(financeActor, remittance.id, {
        resolution: "ACCEPTED_COUNTED",
        note: "Short count accepted under race.",
      }),
      adjustmentsSvc.approveAdjustment(superAdminActor, planted.id),
    ]);
    // Whichever order the collection lock serializes them in, the
    // full-collection write-off is refused (non-final state, or
    // past the final tail bound) and the resolution stands.
    expect(resolveResult.status).toBe("fulfilled");
    expect(writeOffResult.status).toBe("rejected");

    const position = await remittancesSvc.getRiderCodPosition(rider.actor);
    expect(BigInt(position.ledgerOwedPaisa)).toBe(tail);
    const plantedRow = await prisma.financialAdjustment.findUniqueOrThrow({
      where: { id: planted.id },
    });
    expect(plantedRow.status).toBe("REQUESTED");
  });

  it("1b: write-off refused after a REJECTED resolution (collection handed back)", async () => {
    const cod = BigInt(300000);
    const { vendorId } = await makeVendor("1BREJ");
    const rider = await makeRider("1BREJ");
    const delivered = await deliverCod(vendorId, cod.toString(), rider.userId, rider.actor);
    const remittance = await remittancesSvc.submitRemittance(rider.actor, {
      collectionIds: [delivered.collectionId],
      declaredAmountPaisa: cod.toString(),
      method: "CASH",
    });
    await remittancesSvc.verifyRemittance(financeActor, remittance.id, {
      countedAmountPaisa: "250000",
    });
    await remittancesSvc.resolveRemittance(financeActor, remittance.id, {
      resolution: "REJECTED",
      note: "Count does not match; recount with the rider present.",
    });
    await expect(
      adjustmentsSvc.createAdjustment(financeActor, {
        targetType: "COD_COLLECTION",
        targetId: delivered.collectionId,
        amountPaisa: "50000",
        reason: "Write off after rejection handed it back",
      }),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);
  });

  it("6: preparer cannot pay while another payer exists; approver may pay", async () => {
    const ready = await settlementReady("6PAY", BigInt(500000));
    const prepared = await settlementsSvc.prepareSettlement(financeActor, {
      vendorId: ready.vendorId,
    });
    // Super admin approves (preparer was finance).
    await settlementsSvc.approveSettlement(superAdminActor, prepared.id);
    // Preparer paying is refused: the super admin is another
    // eligible payer.
    await expect(
      settlementsSvc.paySettlement(financeActor, prepared.id, {
        method: "BANK_TRANSFER",
        transactionRef: `MR-6PAY-SELF-${RUN}`,
      }),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);
    // The approver paying is allowed (approver ≠ preparer).
    const paid = await settlementsSvc.paySettlement(superAdminActor, prepared.id, {
      method: "BANK_TRANSFER",
      transactionRef: `MR-6PAY-${RUN}`,
    });
    expect(paid.status).toBe("SETTLED");
  });

  it("6: super admin cannot approve own settlement while another approver exists", async () => {
    const ready = await settlementReady("6APPR", BigInt(500000));
    const prepared = await settlementsSvc.prepareSettlement(superAdminActor, {
      vendorId: ready.vendorId,
    });
    // Admin is another eligible approver, so no sole exception.
    await expect(
      settlementsSvc.approveSettlement(superAdminActor, prepared.id),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);
    const approved = await settlementsSvc.approveSettlement(adminActor, prepared.id);
    expect(approved.status).toBe("APPROVED");
    // Payer must differ from preparer (super admin): finance pays.
    await expect(
      settlementsSvc.paySettlement(superAdminActor, prepared.id, {
        method: "BANK_TRANSFER",
        transactionRef: `MR-6APPR-SELF-${RUN}`,
      }),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);
    const paid = await settlementsSvc.paySettlement(financeActor, prepared.id, {
      method: "BANK_TRANSFER",
      transactionRef: `MR-6APPR-${RUN}`,
    });
    expect(paid.status).toBe("SETTLED");
  });
});
