import { readFileSync } from "node:fs";
import { join } from "node:path";

import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

/**
 * Team B — customer billing + return initiation.
 *
 * Customer billing: a confirmed non-vendor (walk-in/counter) booking
 * issues exactly one customer invoice inside the booking transaction,
 * for the snapshotted shipping charge only (COD goods money is a
 * liability, never invoiced), with a balanced AR/revenue accrual.
 * Replays and direct re-calls never create a second invoice; vendor
 * orders get no customer invoice (they keep delivered-shipment
 * periodic generation). The invoice is then visible through the
 * customer-scoped read the /customer/billing page uses.
 *
 * Returns: initiateReturn by tracking ID (the returns-list form's
 * path) opens a REQUESTED return, and a second open return for the
 * same package is refused.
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
const phone = (n: number) =>
  `97798${String(n % 1000).padStart(3, "0")}${RUN_NUM}`.slice(0, 13);

let prisma: import("@prisma/client").PrismaClient;
let bookingsSvc: typeof import("@/server/services/bookings");
let invoicesSvc: typeof import("@/server/services/invoices");
let returnsSvc: typeof import("@/server/services/returns");
let errors: typeof import("@/lib/errors");

const fx: Record<string, string> = {};
let adminActor: import("@/lib/auth/actor").ActorContext;
let serviceCode: string;

function actor(userId: string, customerId: string | null = null) {
  return {
    userId,
    email: `tb-${RUN}@bla.test`,
    fullName: "Team B Admin",
    status: "ACTIVE",
    mustChangePassword: false,
    roles: ["ADMIN"] as never[],
    primaryRole: "ADMIN" as never,
    permissions: new Set([
      "booking.create",
      "booking.read_all",
      "invoice.read",
      "package.return_initiate",
      "package.read_all",
    ]),
    warehouseIds: [],
    membershipRoles: [],
    vendorId: null,
    vendorRole: null,
    driverId: null,
    customerId,
    landingPath: "/admin",
  };
}

function walkInInput(
  overrides: Partial<import("@/server/services/bookings").CreateBookingInput> = {},
): import("@/server/services/bookings").CreateBookingInput {
  return {
    sender: { name: "Counter Sender", phone: phone(42), email: null },
    recipient: {
      name: "Counter Recipient",
      phone: phone(101),
      addressLine: "Lakeside Street 1",
      city: "Town",
      district: fx.district,
      province: "Bagmati",
    },
    pickup: { method: "WAREHOUSE_DROPOFF" as const, originWarehouseId: fx.wh },
    shippingServiceCode: serviceCode,
    paymentMethod: "CASH" as const,
    codAmountPaisa: "500000",
    items: [{ description: "Parcel", quantity: 1, weightKg: 1.0 }],
    ...overrides,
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
  invoicesSvc = await import("@/server/services/invoices");
  returnsSvc = await import("@/server/services/returns");
  errors = await import("@/lib/errors");

  const { hash } = await import("bcryptjs");
  const user = await prisma.user.create({
    data: {
      email: `tb-admin-${RUN}@bla.test`,
      fullName: "Team B Admin",
      passwordHash: await hash("Fixture#2026", 10),
      status: "ACTIVE",
      emailVerifiedAt: new Date(),
    },
  });
  fx.adminUser = user.id;
  adminActor = actor(user.id);

  // Chart accounts the accrual posts to (same upserts as the seed).
  for (const account of [
    { code: "ACCOUNTS_RECEIVABLE", name: "Accounts receivable (counter/customer charges)", kind: "ASSET" },
    { code: "SHIPPING_REVENUE", name: "Shipping revenue", kind: "REVENUE" },
  ]) {
    await prisma.financialAccount.upsert({
      where: { code: account.code },
      update: { name: account.name, kind: account.kind },
      create: { ...account, ownerType: "COMPANY" },
    });
  }

  fx.district = "TB District";
  const existing = await prisma.warehouse.findUnique({ where: { code: "WH-ZTB-01" } });
  const warehouse =
    existing ??
    (await prisma.warehouse.create({
      data: {
        code: "WH-ZTB-01",
        name: "TB Alpha (shared fixture)",
        type: "REGIONAL",
        status: "ACTIVE",
        district: fx.district,
        city: "TB Town",
        province: "Bagmati",
        country: "Nepal",
      },
    }));
  if (warehouse.status !== "ACTIVE") {
    await prisma.warehouse.update({ where: { id: warehouse.id }, data: { status: "ACTIVE" } });
  }
  fx.wh = warehouse.id;
  await prisma.serviceArea.upsert({
    where: { district_name: { district: fx.district, name: "TB Area (shared)" } },
    update: { servingWarehouseId: warehouse.id, isActive: true },
    create: {
      name: "TB Area (shared)",
      district: fx.district,
      city: "TB Town",
      province: "Bagmati",
      servingWarehouseId: warehouse.id,
    },
  });

  serviceCode = `TBSTD${RUN.slice(-5)}`.toUpperCase();
  const service = await prisma.shippingService.create({
    data: { code: serviceCode, name: "TB Standard (test)", estimatedDaysMin: 1, estimatedDaysMax: 3 },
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
});

describe("customer billing (booking-confirmation trigger)", { timeout: 120000 }, () => {
  it("issues one customer invoice for the shipping charge only, COD excluded, journal balanced", async () => {
    const booking = await bookingsSvc.createBooking(
      adminActor,
      walkInInput({ idempotencyKey: `tb-book-${RUN}` }),
    );
    expect(booking.vendorId).toBeNull();
    expect(booking.customerId).not.toBeNull();
    expect(booking.status).toBe("CONFIRMED");
    const shipment = booking.shipments[0];
    const shippingCharge = BigInt(shipment.shippingChargePaisa);
    expect(shippingCharge).toBeGreaterThan(BigInt(0));

    const invoices = await prisma.invoice.findMany({ where: { orderId: booking.id } });
    expect(invoices).toHaveLength(1);
    const invoice = invoices[0];
    expect(invoice.customerId).toBe(booking.customerId);
    expect(invoice.vendorId).toBeNull();
    expect(invoice.status).toBe("ISSUED");
    // Shipping charge only — the Rs 5,000 COD goods amount is not billed.
    expect(invoice.totalPaisa).toBe(shippingCharge);
    expect(invoice.subtotalPaisa).toBe(shippingCharge);

    const lines = await prisma.invoiceLine.findMany({ where: { invoiceId: invoice.id } });
    expect(lines).toHaveLength(1);
    expect(lines[0].kind).toBe("SHIPPING_CHARGE");
    expect(lines[0].shipmentId).toBe(shipment.id);
    expect(lines[0].amountPaisa).toBe(shippingCharge);

    const entries = await prisma.ledgerTransaction.findMany({
      where: { journalRef: invoice.invoiceNumber },
      include: { account: { select: { code: true } } },
    });
    const debits = entries
      .filter((e) => e.direction === "DEBIT")
      .reduce((s, e) => s + e.amountPaisa, BigInt(0));
    const credits = entries
      .filter((e) => e.direction === "CREDIT")
      .reduce((s, e) => s + e.amountPaisa, BigInt(0));
    expect(debits).toBe(shippingCharge);
    expect(credits).toBe(shippingCharge);
    expect(entries.find((e) => e.direction === "DEBIT")?.account.code).toBe(
      "ACCOUNTS_RECEIVABLE",
    );
    expect(entries.find((e) => e.direction === "CREDIT")?.account.code).toBe(
      "SHIPPING_REVENUE",
    );

    fx.orderId = booking.id;
    fx.invoiceId = invoice.id;
    fx.customerId = booking.customerId!;
    fx.trackingId = shipment.packages[0].trackingId;
    fx.packageId = shipment.packages[0].id;
  });

  it("never double-invoices: booking replay and direct re-call return the same invoice", async () => {
    const replay = await bookingsSvc.createBooking(
      adminActor,
      walkInInput({ idempotencyKey: `tb-book-${RUN}` }),
    );
    expect(replay.id).toBe(fx.orderId);

    const again = await prisma.$transaction((tx) =>
      invoicesSvc.createCustomerInvoiceInTx(tx, adminActor, fx.orderId),
    );
    expect(again?.created).toBe(false);
    expect(again?.id).toBe(fx.invoiceId);

    // Concurrent re-calls serialise on the order row lock.
    const [a, b] = await Promise.all([
      prisma.$transaction((tx) =>
        invoicesSvc.createCustomerInvoiceInTx(tx, adminActor, fx.orderId),
      ),
      prisma.$transaction((tx) =>
        invoicesSvc.createCustomerInvoiceInTx(tx, adminActor, fx.orderId),
      ),
    ]);
    expect(a?.id).toBe(fx.invoiceId);
    expect(b?.id).toBe(fx.invoiceId);
    expect(await prisma.invoice.count({ where: { orderId: fx.orderId } })).toBe(1);
  });

  it("is visible on the customer-scoped billing read, and only to that customer", async () => {
    const customerActor = actor(fx.adminUser, fx.customerId);
    const list = await invoicesSvc.listInvoices(customerActor, {});
    expect(list.items.some((i) => i.id === fx.invoiceId)).toBe(true);
    const detail = await invoicesSvc.getInvoice(customerActor, fx.invoiceId);
    expect(detail.customerId).toBe(fx.customerId);
    expect(BigInt(detail.outstandingPaisa)).toBe(BigInt(detail.totalPaisa));

    const otherActor = actor(fx.adminUser, "00000000-0000-4000-8000-000000000000");
    const otherList = await invoicesSvc.listInvoices(otherActor, {});
    expect(otherList.items.some((i) => i.id === fx.invoiceId)).toBe(false);
  });

  it("creates no customer invoice for a vendor order", async () => {
    const vendor = await prisma.vendor.create({
      data: {
        businessName: `TB Vendor ${RUN}`,
        contactName: "TB Contact",
        email: `tb-vendor-${RUN}@bla.test`,
        phone: phone(11),
        verificationStatus: "APPROVED",
        isActive: true,
        createdById: fx.adminUser,
      },
    });
    const booking = await bookingsSvc.createBooking(adminActor, {
      ...walkInInput(),
      vendorId: vendor.id,
      sender: { name: "TB Contact", phone: phone(11), email: null },
    });
    expect(booking.vendorId).toBe(vendor.id);
    expect(await prisma.invoice.count({ where: { orderId: booking.id } })).toBe(0);
    const direct = await prisma.$transaction((tx) =>
      invoicesSvc.createCustomerInvoiceInTx(tx, adminActor, booking.id),
    );
    expect(direct).toBeNull();
  });
});

describe("return initiation by tracking ID (returns-list form path)", { timeout: 120000 }, () => {
  it("opens a REQUESTED return and refuses a second open return for the package", async () => {
    // Fixture: place the parcel in a returnable state at the origin
    // warehouse (the delivery journey that normally gets it there is
    // covered by the deliveries suite).
    await prisma.package.update({
      where: { id: fx.packageId },
      data: { operationalStatus: "READY_FOR_DELIVERY", currentWarehouseId: fx.wh },
    });

    const opened = await returnsSvc.initiateReturn(adminActor, {
      trackingId: fx.trackingId,
      reason: "RECIPIENT_REFUSED",
      notes: "Opened from the returns list",
    });
    expect(opened.status).toBe("REQUESTED");
    expect(opened.trackingId).toBe(fx.trackingId);
    expect(opened.returnNumber).toMatch(/^RTN-/);

    const list = await returnsSvc.listReturns(adminActor, { search: fx.trackingId });
    expect(list.items.some((r) => r.id === opened.id)).toBe(true);

    await expect(
      returnsSvc.initiateReturn(adminActor, {
        trackingId: fx.trackingId,
        reason: "PACKAGE_DAMAGED",
      }),
    ).rejects.toBeInstanceOf(errors.ConflictError);
  });

  it("refuses an unknown tracking ID", async () => {
    await expect(
      returnsSvc.initiateReturn(adminActor, {
        trackingId: `BLA-NOPE-${RUN}`,
        reason: "RECIPIENT_REFUSED",
      }),
    ).rejects.toBeInstanceOf(errors.NotFoundError);
  });
});
