import "server-only";

import { canApproveAt, counterWarehouses } from "@/lib/bookings/scope";
import { lockPackageRow } from "@/server/services/returns";
import { listLocalLevels, validateDestination } from "@/server/services/nepal-directory";
import { notifyUsersInTx } from "@/server/services/notifications";
import { cachedAdminList } from "@/server/services/list-cache";

import { createHash, randomUUID } from "node:crypto";

import { Prisma } from "@prisma/client";
import { z } from "zod";

import { prisma } from "@/lib/db/prisma";
import { AuthorizationError, type ActorContext } from "@/lib/auth/actor";
import { ConflictError, DomainValidationError, NotFoundError } from "@/lib/errors";
import {
  PACKAGE_CATEGORIES,
  PAYMENT_METHODS,
  PICKUP_METHODS,
  VENDOR_BOOKING_ROLES,
} from "@/lib/bookings/domain";
import {
  CANCELLABLE_STATUSES,
  EDITABLE_STATUSES,
} from "@/lib/bookings/lifecycle";
import { generateTrackingId } from "@/lib/bookings/tracking";
import {
  shippingChargePaisa as computeShippingChargePaisa,
  splitPaisa,
} from "@/lib/bookings/pricing-math";
import {
  auditAccessDenied,
  isUniqueViolationOn,
  pageArgs,
  pageMeta,
  parse,
  requirePermAudited,
} from "@/server/services/scoping";
import { findOrCreateCustomer } from "@/server/services/customers";
// TEAM B HOOK (customer billing): sole import for the hook below.
import { createCustomerInvoiceInTx } from "@/server/services/invoices";
import { resolvePricing, parcelWeights } from "@/server/services/pricing";
import {
  initialisePackages,
  type InitialisePackageArgs,
  transitionPackageInTx,
  toPackageView,
  packageInclude,
  type PackageView,
} from "@/server/services/package-lifecycle";

/**
 * Booking flow (docs/business-requirements.md §6; roadmap Phase 3).
 * One chain only: Order → Shipment → Packages (one package per booked
 * unit). The destination district routes the shipment to its serving
 * warehouse; a district with no serving warehouse leaves the shipment
 * UNROUTED — held in a visible state, never silently misrouted.
 * Vendor-submitted bookings land in the approval queue (PENDING);
 * staff-created bookings are approved by default (roadmap Phase 3).
 */

const orderInclude = {
  items: { orderBy: { createdAt: "asc" } },
  shipments: {
    orderBy: { createdAt: "asc" },
    include: { packages: { include: packageInclude, orderBy: { createdAt: "asc" } } },
  },
  vendor: { select: { businessName: true } },
} satisfies Prisma.OrderInclude;

type OrderRow = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;

export interface BookingView {
  id: string;
  orderNumber: string;
  vendorId: string | null;
  vendorName: string | null;
  customerId: string | null;
  senderName: string;
  senderPhone: string;
  originWarehouseId: string | null;
  destinationDistrict: string;
  approvalStatus: string;
  status: string;
  paymentMethod: string;
  paymentStatus: string;
  pickupMethod: string;
  deliveryInstructions: string | null;
  notes: string | null;
  scheduledAt: string | null;
  cancelReason: string | null;
  createdAt: string;
  items: {
    id: string;
    description: string;
    quantity: number;
    unitPricePaisa: string | null;
    weightKg: string | null;
  }[];
  shipments: {
    id: string;
    shipmentNumber: string;
    kind: string;
    routeKind: string;
    originWarehouseId: string;
    destinationWarehouseId: string | null;
    shippingChargePaisa: string;
    codAmountPaisa: string;
    status: string;
    packages: PackageView[];
  }[];
}

function normalDistrict(district: string) {
  switch (district.toLowerCase()) {
    case "ktm": return "Kathmandu";
    case "pokhara": return "Kaski";
    case "bharatpur": return "Chitwan";
    default: return district;
  }
}

export function toBookingView(o: OrderRow): BookingView {
  return {
    id: o.id,
    orderNumber: o.orderNumber,
    vendorId: o.vendorId,
    vendorName: o.vendor?.businessName ?? null,
    customerId: o.customerId,
    senderName: o.senderName,
    senderPhone: o.senderPhone,
    originWarehouseId: o.originWarehouseId,
    destinationDistrict: o.destinationDistrict,
    approvalStatus: o.approvalStatus,
    status: o.status,
    paymentMethod: o.paymentMethod,
    paymentStatus: o.paymentStatus,
    pickupMethod: o.pickupMethod,
    deliveryInstructions: o.deliveryInstructions,
    notes: o.notes,
    scheduledAt: o.scheduledAt?.toISOString() ?? null,
    cancelReason: o.cancelReason,
    createdAt: o.createdAt.toISOString(),
    items: o.items.map((i) => ({
      id: i.id,
      description: i.description,
      quantity: i.quantity,
      unitPricePaisa: i.unitPricePaisa?.toString() ?? null,
      weightKg: i.weightKg?.toString() ?? null,
    })),
    shipments: o.shipments.map((s) => ({
      id: s.id,
      shipmentNumber: s.shipmentNumber,
      kind: s.kind,
      routeKind: s.routeKind,
      originWarehouseId: s.originWarehouseId,
      destinationWarehouseId: s.destinationWarehouseId,
      shippingChargePaisa: s.shippingChargePaisa.toString(),
      codAmountPaisa: s.codAmountPaisa.toString(),
      status: s.status,
      packages: s.packages.map(toPackageView),
    })),
  };
}

// ---------------------------------------------------------------------------
// Creation
// ---------------------------------------------------------------------------

const moneyString = z
  .union([z.string().max(19).regex(/^\d+$/, "Amount must be integer paisa"), z.number().int().nonnegative()])
  .transform((v) => BigInt(v))
  .refine(v => v <= BigInt("9223372036854775807"), "Amount is too large");

export const createBookingSchema = z.object({
  vendorId: z.string().uuid().optional().nullable(),
  sender: z
    .object({
      name: z.string().min(2).max(160),
      phone: z.string().min(7).max(24),
      email: z.string().email().max(254).optional().nullable(),
    })
    .optional()
    .nullable(),
  recipient: z.object({
    name: z.string().min(2).max(160),
    phone: z.string().min(7).max(24),
    altPhone: z.string().max(24).optional().nullable(),
    email: z.string().email().max(254).optional().nullable(),
    addressLine: z.string().min(3).max(300),
    city: z.string().trim().min(2).max(120),
    district: z.string().trim().min(2).max(120).transform(normalDistrict),
    province: z.string().min(2).max(120).optional().nullable(),
    localLevelId: z.number().int().positive().optional(),
    municipality: z.string().max(120).optional().nullable(),
    wardNumber: z.string().max(16).optional().nullable(),
    landmark: z.string().max(200).optional().nullable(),
    // Delivery pin (B on the live map): optional, range-checked,
    // both-or-neither. Stored on every Package of the booking
    // (Package.deliveryLatitude/Longitude); absent = "delivery
    // location not set", never guessed from the address text.
    deliveryLatitude: z.number().min(-90).max(90).optional().nullable(),
    deliveryLongitude: z.number().min(-180).max(180).optional().nullable(),
  }).refine(
    (recipient) =>
      (recipient.deliveryLatitude == null) ===
      (recipient.deliveryLongitude == null),
    {
      message:
        "Delivery latitude and longitude must be set together (or both left empty)",
      path: ["deliveryLatitude"],
    },
  ),
  pickup: z.object({
    method: z.enum(PICKUP_METHODS),
    vendorAddressId: z.string().uuid().optional().nullable(),
    originWarehouseId: z.string().uuid().optional().nullable(),
  }),
  shippingServiceCode: z.string().min(2).max(40).default("STANDARD"),
  expectedFeePaisa: moneyString.optional(),
  paymentMethod: z.enum(PAYMENT_METHODS).default("CASH"),
  codAmountPaisa: moneyString.default(BigInt(0)),
  deliveryInstructions: z.string().max(1000).optional().nullable(),
  notes: z.string().max(1000).optional().nullable(),
  scheduledAt: z.string().datetime().optional().nullable(),
  // Client-supplied idempotency key (mirrors payments): a retried or
  // double-submitted booking with the same key returns the original
  // order instead of creating a duplicate. The charset excludes ":"
  // because bulk rows store derived keys "<bulkKey>:<rowIndex>".
  idempotencyKey: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[A-Za-z0-9._-]+$/)
    .optional(),
  items: z
    .array(
      z.object({
        description: z.string().min(2).max(300),
        quantity: z.number().int().min(1).max(200),
        weightKg: z.number().positive().max(10000),
        unitPricePaisa: moneyString.optional().nullable(),
        sku: z.string().max(80).optional().nullable(),
        lengthCm: z.number().positive().max(1000).optional().nullable(),
        widthCm: z.number().positive().max(1000).optional().nullable(),
        heightCm: z.number().positive().max(1000).optional().nullable(),
        category: z.enum(PACKAGE_CATEGORIES).default("PACKAGE"),
        isFragile: z.boolean().default(false),
        handlingInstructions: z.string().max(500).optional().nullable(),
        restrictedGoodsDeclared: z.boolean().default(false),
      }),
    )
    .min(1)
    .max(20),
});
export type CreateBookingInput = z.input<typeof createBookingSchema>;
type ParsedBooking = z.output<typeof createBookingSchema>;

/** SHA-256 fingerprint of a canonical booking payload (bigint-safe).
 *  Recorded beside the idempotency key so a replay can prove it is
 *  the same request, not a key reused with different details. */
function bookingFingerprint(payload: unknown): string {
  return createHash("sha256")
    .update(
      JSON.stringify(payload, (_key, value) =>
        typeof value === "bigint" ? `bigint:${value.toString()}` : value,
      ),
    )
    .digest("hex");
}

function singleBookingFingerprint(data: ParsedBooking): string {
  const payload = { ...data };
  delete payload.idempotencyKey;
  // A refreshed estimate must not change the identity of an already saved order.
  delete payload.expectedFeePaisa;
  return bookingFingerprint(payload);
}

type BookingIdempotency = { key: string; fingerprint: string };

// A retry must not restore access lost through a role change or branch move.
function checkReplayScope(actor: ActorContext, order: OrderRow) {
  if (actor.permissions.has("booking.read_all")) return;
  if (actor.vendorId) {
    if (actor.vendorId === order.vendorId && actor.vendorRole &&
        VENDOR_BOOKING_ROLES.includes(actor.vendorRole)) return;
  } else if (actor.permissions.has("booking.read_warehouse") && order.originWarehouseId &&
             actor.warehouseIds.includes(order.originWarehouseId)) return;
  throw new AuthorizationError("Booking access changed. Contact the originating warehouse.");
}

/** Bulk replay: the original submission stored one derived key per
 *  row ("<bulkKey>:<rowIndex>"), each carrying the fingerprint of
 *  the whole payload. A retry returns the original set in row
 *  order; a partial set, a different creator, or a fingerprint
 *  mismatch means the key was reused, not retried. */
async function findBulkReplay(
  actor: ActorContext,
  bulk: BookingIdempotency,
  rowCount: number,
): Promise<BookingView[] | null> {
  const derivedKeys = Array.from({ length: rowCount }, (_, i) => `${bulk.key}:${i}`);
  const rows = await prisma.order.findMany({
    where: { idempotencyKey: { in: derivedKeys } },
    include: orderInclude,
  });
  if (rows.length === 0) return null;
  const byKey = new Map(rows.map((row) => [row.idempotencyKey, row]));
  const complete = derivedKeys.every((key) => byKey.has(key));
  const valid =
    complete &&
    rows.every(
      (row) =>
        row.createdById === actor.userId && row.requestFingerprint === bulk.fingerprint,
    );
  if (!valid) {
    throw new ConflictError(
      "Idempotency key was reused with a different bulk booking payload — the original bookings were created with different details",
    );
  }
  for (const row of rows) checkReplayScope(actor, row);
  return derivedKeys.map((key) => toBookingView(byKey.get(key)!));
}

/** Idempotent replay: if an order already exists under this key,
 *  return it — but only to the actor who created it and only when
 *  the payload fingerprint matches. Anything else is a conflict:
 *  the key was reused, not retried. */
async function findBookingReplay(
  actor: ActorContext,
  idempotency: BookingIdempotency,
): Promise<BookingView | null> {
  const existing = await prisma.order.findUnique({
    where: { idempotencyKey: idempotency.key },
    include: orderInclude,
  });
  if (!existing) return null;
  if (
    existing.createdById !== actor.userId ||
    existing.requestFingerprint !== idempotency.fingerprint
  ) {
    throw new ConflictError(
      "Idempotency key was reused with a different booking payload — the original booking was created with different details",
    );
  }
  checkReplayScope(actor, existing);
  return toBookingView(existing);
}

function dec(value: number): Prisma.Decimal {
  return new Prisma.Decimal(value.toFixed(3));
}

/**
 * Everything a booking needs resolved BEFORE its transaction opens:
 * the vendor (with the vendor-actor ownership + role guards), the
 * shipping service, and the COD split. Shared by the single-booking
 * path and the Phase 7 bulk path — the bulk path runs this for EVERY
 * row up front, so a bulk submission is fully validated before any
 * row is created. The drop-off scope pre-check also lives here: it
 * runs before the transaction opens so the denial audit never
 * depends on transaction state. (The authoritative origin-scope
 * chokepoint remains inside the transaction, once the origin
 * warehouse is fully resolved — see createBookingInTx.)
 */
export interface PrecomputedBooking {
  vendor: Prisma.VendorGetPayload<object> | null;
  service: Prisma.ShippingServiceGetPayload<object>;
  vendorSubmitted: boolean;
  codSplit: bigint[];
}

async function validateBookingPreTx(
  actor: ActorContext,
  data: ParsedBooking,
): Promise<PrecomputedBooking> {
  // --- Resolve the vendor / sender -----------------------------------
  let vendor: Prisma.VendorGetPayload<object> | null = null;
  const vendorId = actor.vendorId ?? data.vendorId ?? null;
  if (!actor.vendorId && actor.roles.includes("VENDOR") && !actor.permissions.has("booking.read_all") &&
      !counterWarehouses(actor).length) {
    throw new AuthorizationError("An approved vendor account is required");
  }
  if (actor.vendorId) {
    if (data.vendorId && data.vendorId !== actor.vendorId) {
      await auditAccessDenied(actor, "Order", { reason: "vendor_booking_for_other_vendor" });
      throw new AuthorizationError("Vendor users can only book for their own organisation");
    }
    if (!actor.vendorRole || !VENDOR_BOOKING_ROLES.includes(actor.vendorRole)) {
      await auditAccessDenied(actor, "Order", {
        reason: `vendor_role_cannot_book:${actor.vendorRole ?? "none"}`,
      });
      throw new AuthorizationError(
        "Your vendor role cannot create bookings (Accounts Staff have no booking access)",
      );
    }
  }
  if (vendorId) {
    vendor = await prisma.vendor.findUnique({ where: { id: vendorId } });
    if (!vendor) throw new NotFoundError("Vendor not found");
    if (!vendor.isActive || vendor.verificationStatus !== "APPROVED") {
      throw new ConflictError(
        `Vendor ${vendor.businessName} is not approved for booking (status: ${vendor.verificationStatus})`,
      );
    }
  } else if (!data.sender) {
    throw new DomainValidationError(
      "Walk-in bookings need sender details (or a vendor) — sender is required",
    );
  }

  await validateDestination(data.recipient);
  const service = await prisma.shippingService.findUnique({
    where: { code: data.shippingServiceCode },
  });
  if (!service || !service.isActive) {
    throw new DomainValidationError(`Unknown or inactive shipping service: ${data.shippingServiceCode}`);
  }

  const vendorSubmitted = Boolean(actor.vendorId);
  const totalParcels = data.items.reduce((sum, i) => sum + i.quantity, 0);
  const codSplit = splitPaisa(data.codAmountPaisa, totalParcels);

  // Drop-off scope is validated before the transaction opens so the
  // denial audit never depends on transaction state.
  if (data.pickup.method === "WAREHOUSE_DROPOFF" && data.pickup.originWarehouseId) {
    if (
      !actor.vendorId && actor.warehouseIds.length > 0 &&
      !actor.permissions.has("booking.read_all") &&
      !actor.warehouseIds.includes(data.pickup.originWarehouseId)
    ) {
      await auditAccessDenied(actor, "Order", {
        warehouseId: data.pickup.originWarehouseId,
        reason: "dropoff_warehouse_out_of_scope",
      });
      throw new AuthorizationError("Drop-off warehouse is outside your membership scope");
    }
  }

  return { vendor, service, vendorSubmitted, codSplit };
}

async function requireBookingAccess(actor: ActorContext, data: Pick<ParsedBooking, "pickup">) {
  if (!actor.permissions.has("booking.create") && !(data.pickup.method === "WAREHOUSE_DROPOFF" &&
    counterWarehouses(actor).includes(data.pickup.originWarehouseId ?? ""))) {
    await requirePermAudited(actor, "booking.create", "Order");
  }
}

// Read-only preview and the transactional write share routing, weight bands
// and access checks. A preview never touches customer or order records.
async function planShipment(
  tx: Prisma.TransactionClient,
  actor: ActorContext,
  data: Pick<ParsedBooking, "pickup"> & { items: EstimateInput["items"]; recipient: { city: string; district: string } },
  vendorId: string | undefined,
  serviceId: string,
) {
  // --- Origin warehouse ----------------------------------------------
  let originWarehouseId: string;
  let originDistrict: string;
  let originCity: string;
  let pickupVendorAddressId: string | null = null;
  if (data.pickup.method === "RIDER_PICKUP") {
    if (!vendorId) {
      throw new DomainValidationError("Rider pickup is available for vendor bookings");
    }
    if (!data.pickup.vendorAddressId) {
      throw new DomainValidationError("A pickup address is required for rider pickup");
    }
    const address = await tx.vendorAddress.findUnique({
      where: { id: data.pickup.vendorAddressId },
    });
    if (!address || address.vendorId !== vendorId || address.kind !== "PICKUP") {
      throw new DomainValidationError("Pickup address does not belong to this vendor");
    }
    if (!address.isApproved) {
      throw new DomainValidationError(
        "Pickup address is not approved yet — an administrator must approve it before rider pickup bookings",
      );
    }
    pickupVendorAddressId = address.id;
    originDistrict = normalDistrict(address.district.trim());
    originCity = address.city.trim();
    const assignments = await tx.vendorWarehouseAssignment.findMany({
      where: { vendorId, kind: "ORIGIN", isActive: true },
      select: { warehouse: { select: { id: true, district: true, status: true } } },
      take: 2,
    });
    if (assignments.length > 1) throw new ConflictError("Ask an admin to select one pickup warehouse.");
    const home = assignments[0]?.warehouse;
    const areas = await tx.serviceArea.findMany({
      where: { district: { equals: originDistrict, mode: "insensitive" }, isActive: true,
        servingWarehouse: { status: "ACTIVE" } },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    });
    const cityMatches = areas.filter(a => a.city?.toLowerCase() === originCity.toLowerCase());
    const served = cityMatches.length ? cityMatches : areas;
    if (home) {
      const covered = served.length ? served.some(a => a.servingWarehouseId === home.id)
        : home.district.toLowerCase() === originDistrict.toLowerCase();
      if (home.status !== "ACTIVE" || !covered) {
        throw new DomainValidationError("Choose an address served by your pickup warehouse or drop off at a counter.");
      }
      originWarehouseId = home.id;
    } else {
      // Legacy vendors with no assignment can use one unambiguous service area.
      if (new Set(served.map(a => a.servingWarehouseId)).size !== 1) {
        throw new DomainValidationError("Ask an admin to assign a pickup warehouse.");
      }
      originWarehouseId = served[0].servingWarehouseId;
    }
  } else {
    if (!data.pickup.originWarehouseId) {
      throw new DomainValidationError("Choose the warehouse the parcel is dropped off at");
    }
    originWarehouseId = data.pickup.originWarehouseId;
    const warehouse = await tx.warehouse.findUnique({ where: { id: originWarehouseId } });
    if (!warehouse || warehouse.status !== "ACTIVE") {
      throw new DomainValidationError("Drop-off warehouse is not an active warehouse");
    }
    originDistrict = warehouse.district;
    originCity = warehouse.city;
  }

  // Origin scope chokepoint (Phase 6 security review F2+F3): every
  // creation path — warehouse drop-off AND the vendor pickup address
  // derivation above — funnels through this single assertion once
  // the origin warehouse is fully resolved and before the order is
  // persisted. A non-vendor actor without booking.read_all may only
  // create bookings originating at a warehouse they are a member of;
  // an empty membership list therefore means NO scope (the old
  // drop-off-only check treated it as unscoped), and a pickup
  // derived from another warehouse's service area is refused the
  // same way. A null origin (UNROUTED) has nothing to scope.
  // Vendor actors and global (booking.read_all) actors are exempt,
  // exactly as before. The denial audit uses the shared prisma
  // client, so it survives this transaction's rollback.
  if (
    !actor.vendorId &&
    !actor.permissions.has("booking.read_all") &&
    originWarehouseId &&
    !actor.warehouseIds.includes(originWarehouseId)
  ) {
    await auditAccessDenied(actor, "Order", {
      warehouseId: originWarehouseId,
      reason: "origin_warehouse_out_of_scope",
    });
    throw new AuthorizationError("Drop-off warehouse is outside your membership scope");
  }

  // --- Destination routing by district --------------------------------
  const destAreas = await tx.serviceArea.findMany({
    where: { district: { equals: data.recipient.district, mode: "insensitive" },
      isActive: true, servingWarehouse: { status: "ACTIVE" } },
    orderBy: [{ name: "asc" }, { id: "asc" }],
  });
  const exactAreas = destAreas.filter(a => a.city?.toLowerCase() === data.recipient.city.toLowerCase());
  const districtAreas = destAreas.filter(a => !a.city);
  const matches = exactAreas.length ? exactAreas : districtAreas.length ? districtAreas : destAreas;
  if (new Set(matches.map(a => a.servingWarehouseId)).size > 1) {
    throw new DomainValidationError("Multiple warehouses serve this district. Ask dispatch to confirm the service area.");
  }
  const destArea = matches[0] ?? null;
  let destinationWarehouseId: string | null = destArea?.servingWarehouseId ?? null;
  if (!destinationWarehouseId) {
    const districtWarehouses = await tx.warehouse.findMany({
      where: { district: { equals: data.recipient.district, mode: "insensitive" }, status: "ACTIVE" },
      select: { id: true, city: true },
    });
    const local = districtWarehouses.filter(w => w.city.toLowerCase() === data.recipient.city.toLowerCase());
    const candidates = local.length ? local : districtWarehouses;
    if (candidates.length > 1) throw new DomainValidationError("Ask dispatch to configure the destination service area.");
    destinationWarehouseId = candidates[0]?.id ?? null;
  }
  const routeKind = !destinationWarehouseId
    ? "UNROUTED"
    : destinationWarehouseId === originWarehouseId
      ? "LAST_MILE"
      : "INTER_WAREHOUSE";

  const originAreas = await tx.serviceArea.findMany({
    where: { servingWarehouseId: originWarehouseId, isActive: true,
      district: { equals: originDistrict, mode: "insensitive" } },
    orderBy: [{ name: "asc" }, { id: "asc" }],
  });
  const originArea = originAreas.find(a => a.city?.toLowerCase() === originCity.toLowerCase())
    ?? originAreas.find(a => !a.city) ?? originAreas[0];

  // --- Pricing snapshot ------------------------------------------------
  // Phase 10 slice 2 (P3-11): the weight BAND must be selected on
  // the same billable weight the charge is computed from. The old
  // code resolved the band on the DECLARED total, then computed
  // billable weights with that rule's volumetric divisor — when
  // volumetric weight pushed the parcel into a different band, the
  // booking was priced by a rule whose band it was not in. Resolve
  // to a fixed point instead: billable under the current rule →
  // re-resolve the band on that billable → repeat while the rule
  // changes (bounded; bands and divisors are configuration, and
  // two rounds settle any realistic tariff).
  const declaredTotal = data.items.reduce(
    (sum, i) => sum.plus(dec(i.weightKg).mul(i.quantity)),
    new Prisma.Decimal(0),
  );
  const computePlans = (volumetricDivisor: number) => {
    let total = new Prisma.Decimal(0);
    const plans = data.items.map((item) => {
      const weights = parcelWeights({
        declaredWeightKg: dec(item.weightKg),
        lengthCm: item.lengthCm ? dec(item.lengthCm) : null,
        widthCm: item.widthCm ? dec(item.widthCm) : null,
        heightCm: item.heightCm ? dec(item.heightCm) : null,
        volumetricDivisor,
      });
      total = total.plus(weights.billableKg.mul(item.quantity));
      return { item, weights };
    });
    return { plans, total };
  };
  let pricing = await resolvePricing(tx, {
    shippingServiceId: serviceId,
    originServiceAreaId: originArea?.id ?? null,
    destinationServiceAreaId: destArea?.id ?? null,
    totalBillableWeightKg: declaredTotal,
  });
  let { plans: parcelPlans, total: totalBillable } = computePlans(
    pricing.rule.volumetricDivisor,
  );
  const checkBands = !totalBillable.equals(declaredTotal);
  for (let round = 0; checkBands && round < 3; round++) {
    const next = await resolvePricing(tx, {
      shippingServiceId: serviceId,
      originServiceAreaId: originArea?.id ?? null,
      destinationServiceAreaId: destArea?.id ?? null,
      totalBillableWeightKg: totalBillable,
    });
    if (next.rule.id === pricing.rule.id) break;
    if (round === 2) throw new DomainValidationError("Check weight bands and volumetric divisors for this route.");
    pricing = next;
    ({ plans: parcelPlans, total: totalBillable } = computePlans(
      pricing.rule.volumetricDivisor,
    ));
  }
  const shippingChargePaisa = computeShippingChargePaisa(
    pricing.rule.baseRatePaisa,
    pricing.rule.perKgRatePaisa,
    totalBillable,
  );

  return { originWarehouseId, pickupVendorAddressId, destinationWarehouseId, routeKind,
    destArea, pricing, totalBillable, parcelPlans, shippingChargePaisa } as const;
}

const estimateSchema = createBookingSchema.pick({ pickup: true, shippingServiceCode: true }).extend({
  localLevelId: z.number().int().positive(),
  items: z.array(createBookingSchema.shape.items.element.pick({
    quantity: true, weightKg: true, lengthCm: true, widthCm: true, heightCm: true,
  })).min(1).max(20),
});
export type EstimateInput = z.input<typeof estimateSchema>;

export async function estimateBooking(actor: ActorContext, input: EstimateInput) {
  const data = parse(estimateSchema, input);
  await requireBookingAccess(actor, data);
  if (actor.vendorId && (!actor.vendorRole || !VENDOR_BOOKING_ROLES.includes(actor.vendorRole))) {
    throw new AuthorizationError("Booking access required.");
  }
  if (actor.vendorId) {
    const active = await prisma.vendor.findFirst({
      where: { id: actor.vendorId, isActive: true, verificationStatus: "APPROVED" },
      select: { id: true },
    });
    if (!active) throw new ConflictError("An approved vendor account is required.");
  } else if (actor.roles.includes("VENDOR") && !actor.permissions.has("booking.read_all") &&
             !counterWarehouses(actor).length) {
    throw new AuthorizationError("An approved vendor account is required.");
  }
  const recipient = (await listLocalLevels()).find(row => row.id === data.localLevelId);
  if (!recipient) throw new DomainValidationError("Select a delivery municipality.");
  const service = await prisma.shippingService.findFirst({
    where: { code: data.shippingServiceCode, isActive: true }, select: { id: true },
  });
  if (!service) throw new DomainValidationError("Choose an active shipping service.");
  const plan = await planShipment(prisma, actor, { ...data, recipient }, actor.vendorId ?? undefined, service.id);
  return {
    feePaisa: plan.shippingChargePaisa.toString(),
    billableKg: plan.totalBillable.toString(),
    needsRouting: plan.routeKind === "UNROUTED",
  };
}

interface CreatedBooking {
  view: BookingView;
  routeKind: string;
  orderId: string;
  orderNumber: string;
}

/**
 * The in-transaction creation core, shared by single booking
 * (createBookingOnce) and bulk booking (createBulkBookings): people,
 * origin resolution + the Phase 6 origin-scope chokepoint,
 * destination routing, the pricing snapshot, and Order → Shipment →
 * Packages (+ invoice-side charge snapshot on the shipment). It only
 * ever writes through `tx`, so a caller running several rows in one
 * transaction gets all-or-nothing semantics for free. The audit row is part of the same commit.
 */
async function createBookingInTx(
  tx: Prisma.TransactionClient,
  actor: ActorContext,
  data: ParsedBooking,
  precomputed: PrecomputedBooking,
  idempotency?: BookingIdempotency,
  bulk = false,
): Promise<CreatedBooking> {
  const { vendor, service, vendorSubmitted, codSplit } = precomputed;
    // Serialize against reassignment and suspension after preflight.
    if (vendor) {
      const active = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM app."Vendor" WHERE id = ${vendor.id}
          AND "isActive" AND "verificationStatus" = 'APPROVED' FOR SHARE`;
      if (!active.length) throw new ConflictError("An approved, active vendor is required.");
    }
    // --- People: duplicate-aware customer records ---------------------
    const recipientCustomer = await findOrCreateCustomer(
      tx,
      {
        fullName: data.recipient.name,
        phone: data.recipient.phone,
        email: data.recipient.email ?? null,
      },
      actor.userId,
    );
    let senderCustomerId: string | null = null;
    let senderName: string;
    let senderPhone: string;
    let senderEmail: string | null;
    if (vendor) {
      senderName = vendor.contactName;
      senderPhone = vendor.phone;
      senderEmail = vendor.email;
    } else {
      const senderCustomer = await findOrCreateCustomer(
        tx,
        {
          fullName: data.sender!.name,
          phone: data.sender!.phone,
          email: data.sender!.email ?? null,
        },
        actor.userId,
      );
      senderCustomerId = senderCustomer.id;
      senderName = data.sender!.name;
      senderPhone = data.sender!.phone;
      senderEmail = data.sender!.email ?? null;
    }

    const { originWarehouseId, pickupVendorAddressId, destinationWarehouseId, routeKind,
      destArea, pricing, totalBillable, parcelPlans, shippingChargePaisa } =
      await planShipment(tx, actor, data, vendor?.id, service.id);
    if (data.expectedFeePaisa !== undefined && shippingChargePaisa !== data.expectedFeePaisa) {
      throw new ConflictError("Shipping fee changed. Refresh the estimate and check the new price.");
    }

    // --- Business numbers --------------------------------------------------
    const [numbers] = await tx.$queryRaw<{ ord: bigint; shp: bigint }[]>`
      SELECT nextval('app.order_number_seq') AS ord, nextval('app.shipment_number_seq') AS shp`;

    const order = await tx.order.create({
      data: {
        orderNumber: `ORD-${numbers.ord.toString()}`,
        vendorId: vendor?.id ?? null,
        customerId: senderCustomerId,
        createdById: actor.userId,
        createdByRole: actor.primaryRole ?? "UNKNOWN",
        senderName,
        senderPhone,
        senderEmail,
        originWarehouseId,
        destinationDistrict: data.recipient.district,
        destinationServiceAreaId: destArea?.id ?? null,
        approvalStatus: vendorSubmitted ? "PENDING" : "APPROVED",
        approvedById: vendorSubmitted ? null : actor.userId,
        approvedAt: vendorSubmitted ? null : new Date(),
        status: vendorSubmitted ? "SUBMITTED" : "CONFIRMED",
        paymentMethod: data.paymentMethod,
        pickupMethod: data.pickup.method,
        pickupVendorAddressId,
        deliveryInstructions: data.deliveryInstructions ?? null,
        notes: data.notes ?? null,
        scheduledAt: data.scheduledAt ? new Date(data.scheduledAt) : null,
        idempotencyKey: idempotency?.key ?? null,
        requestFingerprint: idempotency?.fingerprint ?? null,
      },
    });
    const createdItems = data.items.map(i => ({
      id: randomUUID(), orderId: order.id, description: i.description,
      quantity: i.quantity, unitPricePaisa: i.unitPricePaisa ?? null,
      weightKg: dec(i.weightKg), sku: i.sku ?? null,
    }));
    await tx.orderItem.createMany({ data: createdItems });

    const expectedDeliveryAt =
      service.estimatedDaysMax != null
        ? new Date(Date.now() + service.estimatedDaysMax * 24 * 60 * 60 * 1000)
        : null;

    const shipment = await tx.shipment.create({
      data: {
        shipmentNumber: `SHP-${numbers.shp.toString()}`,
        orderId: order.id,
        kind: "FORWARD",
        originWarehouseId,
        destinationWarehouseId,
        destinationServiceAreaId: destArea?.id ?? null,
        routeKind,
        shippingServiceId: service.id,
        pricingRuleId: pricing.rule.id,
        shippingChargePaisa,
        codAmountPaisa: data.codAmountPaisa,
        expectedDeliveryAt,
        totalWeightKg: totalBillable,
      },
    });

    // --- Packages: one per booked unit ------------------------------------
    const parcels: InitialisePackageArgs[] = [];
    let parcelIndex = 0;
    for (const [planIndex, plan] of parcelPlans.entries()) {
      const item = data.items[planIndex];
      const orderItem = createdItems[planIndex];
      for (let unit = 0; unit < item.quantity; unit++) {
        const cod = codSplit[parcelIndex] ?? BigInt(0);
        parcelIndex++;
        parcels.push({
          trackingId: generateTrackingId(),
          shipmentId: shipment.id,
          orderId: order.id,
          recipientName: data.recipient.name,
          recipientPhone: data.recipient.phone,
          recipientAltPhone: data.recipient.altPhone ?? null,
          recipientEmail: data.recipient.email ?? null,
          recipientCustomerId: recipientCustomer.id,
          deliveryAddress: data.recipient.addressLine,
          deliveryCity: data.recipient.city,
          deliveryDistrict: data.recipient.district,
          deliveryProvince: data.recipient.province ?? null,
          deliveryLocalLevelId: data.recipient.localLevelId ?? null,
          municipality: data.recipient.municipality ?? null,
          wardNumber: data.recipient.wardNumber ?? null,
          landmark: data.recipient.landmark ?? null,
          // Full 7dp precision — dec() rounds to 3dp for weights.
          deliveryLatitude:
            data.recipient.deliveryLatitude != null
              ? new Prisma.Decimal(data.recipient.deliveryLatitude)
              : null,
          deliveryLongitude:
            data.recipient.deliveryLongitude != null
              ? new Prisma.Decimal(data.recipient.deliveryLongitude)
              : null,
          declaredWeightKg: dec(item.weightKg),
          volumetricWeightKg: plan.weights.volumetricKg,
          billableWeightKg: plan.weights.billableKg,
          lengthCm: item.lengthCm ? dec(item.lengthCm) : null,
          widthCm: item.widthCm ? dec(item.widthCm) : null,
          heightCm: item.heightCm ? dec(item.heightCm) : null,
          declaredValuePaisa: item.unitPricePaisa ?? null,
          description: item.description,
          category: item.category,
          isFragile: item.isFragile,
          handlingInstructions: item.handlingInstructions ?? null,
          restrictedGoodsDeclared: item.restrictedGoodsDeclared,
          codAmountPaisa: cod,
          currentWarehouseId: originWarehouseId,
          actorId: actor.userId,
          actorRole: actor.primaryRole,
          orderItemId: orderItem?.id ?? null,
          packageItemDescription: item.description,
          packageItemDeclaredValuePaisa: item.unitPricePaisa ?? null,
        });
      }
    }

    await initialisePackages(tx, parcels);

    if (vendorSubmitted) {
      const team = await tx.warehouseMembership.findMany({
        where: { warehouseId: originWarehouseId, revokedAt: null, user: { status: "ACTIVE" },
          role: { code: { in: ["WAREHOUSE_ADMIN", "WAREHOUSE_STAFF"] }, isActive: true } },
        select: { userId: true },
      });
      await notifyUsersInTx(tx, team.map(m => m.userId), {
        category: "GENERAL", entityType: "Order", entityId: order.id,
        title: `Review ${order.orderNumber}`,
        body: data.pickup.method === "RIDER_PICKUP" ? "Vendor pickup requested." : "Counter drop-off requested.",
        dedupeKey: `booking-review:${order.id}`,
      });
    }

    // TEAM B HOOK (customer billing): issue the counter invoice for
    // a confirmed non-vendor booking inside this transaction
    // (no-op for vendor orders — see invoices.createCustomerInvoiceInTx).
    if (!vendor) await createCustomerInvoiceInTx(tx, actor, order.id);
    await tx.auditLog.create({ data: {
      actorId: actor.userId, actorRole: actor.primaryRole,
      action: routeKind === "UNROUTED" ? "booking.create_unrouted" : "booking.create",
      entityType: "Order", entityId: order.id, warehouseId: originWarehouseId,
      after: {
        orderNumber: order.orderNumber, routeKind, destinationDistrict: data.recipient.district,
        packages: parcels.length, ...(bulk ? { bulk: true } : {}),
      },
    } });

    const full = await tx.order.findUniqueOrThrow({
      where: { id: order.id },
      include: orderInclude,
    });
    return { view: toBookingView(full), routeKind, orderId: order.id, orderNumber: order.orderNumber };
}

async function createBookingOnce(
  actor: ActorContext,
  data: ParsedBooking,
  idempotency?: BookingIdempotency,
): Promise<BookingView> {
  const precomputed = await validateBookingPreTx(actor, data);
  // The default five-second interactive transaction expires over WAN links.
  const view = await prisma.$transaction(
    tx => createBookingInTx(tx, actor, data, precomputed, idempotency),
    { maxWait: 5_000, timeout: 30_000 },
  );
  return view.view;
}

export async function findCounterVendors(actor: ActorContext, search: string) {
  if ((!actor.permissions.has("booking.read_all") && !counterWarehouses(actor).length) ||
      (!actor.permissions.has("booking.create") && !counterWarehouses(actor).length) || actor.vendorId) {
    throw new AuthorizationError("Counter access required");
  }
  const term = search.trim();
  if (term.length < 2 || term.length > 100) return [];
  return prisma.vendor.findMany({
    where: { isActive: true, verificationStatus: "APPROVED",
      OR: [{ businessName: { contains: term, mode: "insensitive" } }, { phone: term }] },
    select: { id: true, businessName: true },
    take: 20, orderBy: [{ businessName: "asc" }, { id: "asc" }],
  });
}

export async function createBooking(
  actor: ActorContext,
  input: CreateBookingInput,
): Promise<BookingView> {
  const data = parse(createBookingSchema, input);
  await requireBookingAccess(actor, data);
  const idempotency: BookingIdempotency | undefined = data.idempotencyKey
    ? { key: data.idempotencyKey, fingerprint: singleBookingFingerprint(data) }
    : undefined;
  // Idempotent replay: a retried submission returns the original
  // booking instead of creating a duplicate.
  if (idempotency) {
    const replay = await findBookingReplay(actor, idempotency);
    if (replay) return replay;
  }
  // Tracking IDs are random + check-digited and DB-unique; a collision
  // (astronomically unlikely) retries the whole creation with fresh IDs.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await createBookingOnce(actor, data, idempotency);
    } catch (error) {
      if (isUniqueViolationOn(error, "trackingId") && attempt < 2) continue;
      // A concurrent submission with the same key won the race: the
      // unique index stopped the duplicate — return the winner.
      if (idempotency && isUniqueViolationOn(error, "idempotencyKey")) {
        const replay = await findBookingReplay(actor, idempotency);
        if (replay) return replay;
      }
      throw error;
    }
  }
  throw new ConflictError("Could not allocate unique tracking IDs — please retry");
}

// ---------------------------------------------------------------------------
// Bulk creation (Phase 7: vendor bulk booking)
// ---------------------------------------------------------------------------

export const createBulkBookingsSchema = z.object({
  orders: z.array(createBookingSchema).min(1).max(50),
  // One key for the whole submission; rows store derived keys
  // "<key>:<rowIndex>" with the fingerprint of the full payload, so
  // a retried bulk returns the original set instead of duplicating
  // up to 50 bookings. Per-row keys are ignored in bulk.
  idempotencyKey: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[A-Za-z0-9._-]+$/)
    .optional(),
});
export type CreateBulkBookingsInput = z.input<typeof createBulkBookingsSchema>;

/** Re-throw a per-row failure with its 1-based row number prefixed,
 *  preserving the error class (a scope denial stays a 403, a vendor
 *  conflict stays a 409, a validation failure stays a 400). */
function withRowContext(error: unknown, rowIndex: number): unknown {
  const prefix = `Row ${rowIndex + 1}: `;
  if (error instanceof AuthorizationError) return new AuthorizationError(prefix + error.message);
  if (error instanceof ConflictError) return new ConflictError(prefix + error.message);
  if (error instanceof NotFoundError) return new NotFoundError(prefix + error.message);
  if (error instanceof DomainValidationError) {
    return new DomainValidationError(prefix + error.message);
  }
  return error;
}

/**
 * Bulk booking: 1–50 bookings created all-or-nothing.
 *
 * Semantics (identical scoping/pricing to single booking, per row):
 *  1. Every row is schema-parsed first — a failure aborts the whole
 *     submission with a DomainValidationError naming the row
 *     ("Row 3: …") and nothing is created.
 *  2. Every row then runs the same pre-transaction validations as
 *     createBookingOnce (vendor ownership/role, vendor approval,
 *     service, drop-off scope) — again, any failure aborts all rows.
 *  3. All rows are created inside ONE transaction through the shared
 *     createBookingInTx core (which re-checks origin scope per row
 *     once the origin is resolved), so any in-transaction failure —
 *     including a later row's scope denial — rolls back every row:
 *     zero orders/packages persist from a failed bulk call.
 *  4. A tracking-ID collision retries the WHOLE bulk (up to 3
 *     attempts), mirroring createBooking.
 * Pricing is the shared core's pricing path, so a bulk row charges
 * exactly what the same input charges as a single booking.
 */
export async function createBulkBookings(
  actor: ActorContext,
  input: CreateBulkBookingsInput,
): Promise<BookingView[]> {
  await requirePermAudited(actor, "booking.create", "Order");
  const rawOrders: unknown = (input as { orders?: unknown } | null)?.orders;
  if (!Array.isArray(rawOrders) || rawOrders.length < 1) {
    throw new DomainValidationError(
      "Bulk booking needs at least one row — orders must be a non-empty array",
    );
  }
  if (rawOrders.length > 50) {
    throw new DomainValidationError(
      `Bulk booking is limited to 50 rows per submission — received ${rawOrders.length}`,
    );
  }

  // Phase 1: schema-parse every row before anything is created.
  const parsedRows: ParsedBooking[] = [];
  for (let i = 0; i < rawOrders.length; i++) {
    const result = createBookingSchema.safeParse(rawOrders[i]);
    if (!result.success) {
      const issue = result.error.issues[0];
      const where = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
      throw new DomainValidationError(
        `Row ${i + 1}: ${where}${issue?.message ?? "Invalid input"}`,
      );
    }
    parsedRows.push(result.data);
  }

  // Idempotent replay: one key covers the whole submission. Per-row
  // keys are ignored in bulk; rows store derived keys instead.
  const rawKey: unknown = (input as { idempotencyKey?: unknown } | null)?.idempotencyKey;
  let bulkIdempotency: BookingIdempotency | undefined;
  if (rawKey !== undefined && rawKey !== null) {
    const keyResult = createBulkBookingsSchema.shape.idempotencyKey.safeParse(rawKey);
    if (!keyResult.success || !keyResult.data) {
      throw new DomainValidationError("Invalid idempotencyKey");
    }
    bulkIdempotency = {
      key: keyResult.data,
      fingerprint: bookingFingerprint(
        parsedRows.map((row) => {
          const payload = { ...row };
          delete payload.idempotencyKey;
          return payload;
        }),
      ),
    };
    const replay = await findBulkReplay(actor, bulkIdempotency, parsedRows.length);
    if (replay) return replay;
  }

  // Phase 2: the single-booking pre-transaction validations, per row.
  const precomputed: PrecomputedBooking[] = [];
  for (let i = 0; i < parsedRows.length; i++) {
    try {
      precomputed.push(await validateBookingPreTx(actor, parsedRows[i]));
    } catch (error) {
      throw withRowContext(error, i);
    }
  }

  // Phase 3: one transaction for all rows; retry the whole bulk on a
  // tracking-ID collision, exactly like createBooking.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const created = await prisma.$transaction(
        async (tx) => {
          const results: CreatedBooking[] = [];
          for (let i = 0; i < parsedRows.length; i++) {
            try {
              results.push(
                await createBookingInTx(
                  tx,
                  actor,
                  parsedRows[i],
                  precomputed[i],
                  bulkIdempotency
                    ? { key: `${bulkIdempotency.key}:${i}`, fingerprint: bulkIdempotency.fingerprint }
                    : undefined,
                  true,
                ),
              );
            } catch (error) {
              // Keep tracking collisions and idempotency races
              // unwrapped so the outer retry/replay checks can
              // recognise them.
              if (
                isUniqueViolationOn(error, "trackingId") ||
                isUniqueViolationOn(error, "idempotencyKey")
              ) {
                throw error;
              }
              throw withRowContext(error, i);
            }
          }
          return results;
        },
        { timeout: 120_000, maxWait: 20_000 },
      );
      return created.map((c) => c.view);
    } catch (error) {
      if (isUniqueViolationOn(error, "trackingId") && attempt < 2) continue;
      // A concurrent submission with the same key won the race: the
      // whole transaction rolled back — return the winner's set.
      if (bulkIdempotency && isUniqueViolationOn(error, "idempotencyKey")) {
        const replay = await findBulkReplay(actor, bulkIdempotency, parsedRows.length);
        if (replay) return replay;
      }
      throw error;
    }
  }
  throw new ConflictError("Could not allocate unique tracking IDs — please retry");
}

// ---------------------------------------------------------------------------
// Reads (force-scoped)
// ---------------------------------------------------------------------------

/** Resolve read access to one order, or throw with an audit row.
 *  Cross-tenant access (vendor/customer) is hidden as 404. */
async function requireBookingReadable(actor: ActorContext, orderId: string): Promise<OrderRow> {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: orderInclude });
  if (!order) throw new NotFoundError("Booking not found");
  if (actor.permissions.has("booking.read_all")) return order;
  if (actor.vendorId) {
    if (order.vendorId === actor.vendorId) return order;
    await auditAccessDenied(actor, "Order", { entityId: orderId, reason: "cross_vendor_booking_read" });
    throw new NotFoundError("Booking not found");
  }
  if (actor.customerId) {
    const isSender = order.customerId === actor.customerId;
    const isRecipient = order.shipments.some((s) =>
      s.packages.some((p) => p.recipientCustomerId === actor.customerId),
    );
    if (isSender || isRecipient) return order;
    await auditAccessDenied(actor, "Order", { entityId: orderId, reason: "cross_customer_booking_read" });
    throw new NotFoundError("Booking not found");
  }
  // H-S1: membership alone is not read scope — riders/drivers hold a
  // home-warehouse membership but no booking.read_warehouse, and must
  // not read every booking at that warehouse.
  if (actor.warehouseIds.length > 0 && actor.permissions.has("booking.read_warehouse")) {
    const inScope =
      (order.originWarehouseId && actor.warehouseIds.includes(order.originWarehouseId)) ||
      order.approvalStatus !== "PENDING" && order.shipments.some(
        (s) => s.destinationWarehouseId && actor.warehouseIds.includes(s.destinationWarehouseId),
      );
    if (inScope) return order;
    await auditAccessDenied(actor, "Order", {
      entityId: orderId,
      warehouseId: order.originWarehouseId,
      reason: "booking_outside_warehouse_scope",
    });
    throw new AuthorizationError("Booking is outside your warehouse scope");
  }
  await auditAccessDenied(actor, "Order", { entityId: orderId, reason: "no_booking_read_scope" });
  throw new AuthorizationError("You do not have access to bookings");
}

export async function getBooking(actor: ActorContext, orderId: string): Promise<BookingView> {
  return toBookingView(await requireBookingReadable(actor, orderId));
}

export interface BookingListItem {
  id: string;
  orderNumber: string;
  vendorId: string | null;
  vendorName: string | null;
  senderName: string;
  destinationDistrict: string;
  approvalStatus: string;
  status: string;
  originWarehouseId: string | null;
  routeKind: string | null;
  destinationWarehouseId: string | null;
  packageCount: number;
  codAmountPaisa: string;
  shippingChargePaisa: string;
  createdAt: string;
}

async function listBookingsUncached(
  actor: ActorContext,
  query: {
    search?: string;
    status?: string;
    approvalStatus?: string;
    vendorId?: string;
    page?: number;
    pageSize?: number;
  } = {},
): Promise<{ bookings: BookingListItem[]; meta: ReturnType<typeof pageMeta> }> {
  const { skip, take, page, pageSize } = pageArgs(query.page ?? 1, query.pageSize ?? 25);
  let scope: Prisma.OrderWhereInput;
  if (actor.permissions.has("booking.read_all")) {
    scope = query.vendorId ? { vendorId: query.vendorId } : {};
  } else if (actor.vendorId) {
    scope = { vendorId: actor.vendorId };
  } else if (actor.customerId) {
    scope = {
      OR: [
        { customerId: actor.customerId },
        { packages: { some: { recipientCustomerId: actor.customerId } } },
      ],
    };
  } else if (
    actor.warehouseIds.length > 0 &&
    actor.permissions.has("booking.read_warehouse")
  ) {
    // H-S1: see requireBookingReadable — membership without the
    // scoped read permission (riders/drivers) gets no warehouse list.
    scope = {
      OR: [
        { originWarehouseId: { in: actor.warehouseIds } },
        { approvalStatus: { not: "PENDING" }, shipments: { some: { destinationWarehouseId: { in: actor.warehouseIds } } } },
      ],
    };
  } else {
    await auditAccessDenied(actor, "Order", { reason: "no_booking_read_scope" });
    throw new AuthorizationError("You do not have access to bookings");
  }
  // P3-1: scope and filters are composed with AND, never spread into
  // one object — for customer/warehouse actors the scope itself is an
  // OR clause, and a spread search OR would overwrite it, silently
  // dropping the tenant filter and leaking every tenant's bookings.
  const where: Prisma.OrderWhereInput = {
    AND: [
      scope,
      ...(query.status ? [{ status: query.status }] : []),
      ...(query.approvalStatus ? [{ approvalStatus: query.approvalStatus }] : []),
      ...(query.search
        ? [
            {
              OR: [
                { orderNumber: { contains: query.search, mode: "insensitive" } },
                { senderName: { contains: query.search, mode: "insensitive" } },
                {
                  packages: {
                    some: { trackingId: { contains: query.search, mode: "insensitive" } },
                  },
                },
              ],
            } as Prisma.OrderWhereInput,
          ]
        : []),
    ],
  };
  const [rows, total] = await Promise.all([
    prisma.order.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip,
      take,
      include: {
        vendor: { select: { businessName: true } },
        shipments: {
          select: {
            routeKind: true,
            destinationWarehouseId: true,
            codAmountPaisa: true,
            shippingChargePaisa: true,
            _count: { select: { packages: true } },
          },
        },
      },
    }),
    prisma.order.count({ where }),
  ]);
  return {
    bookings: rows.map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber,
      vendorId: o.vendorId,
      vendorName: o.vendor?.businessName ?? null,
      senderName: o.senderName,
      destinationDistrict: o.destinationDistrict,
      approvalStatus: o.approvalStatus,
      status: o.status,
      originWarehouseId: o.originWarehouseId,
      routeKind: o.shipments[0]?.routeKind ?? null,
      destinationWarehouseId: o.shipments[0]?.destinationWarehouseId ?? null,
      packageCount: o.shipments.reduce((n, s) => n + s._count.packages, 0),
      codAmountPaisa: o.shipments.reduce((n, s) => n + s.codAmountPaisa, BigInt(0)).toString(),
      shippingChargePaisa: o.shipments
        .reduce((n, s) => n + s.shippingChargePaisa, BigInt(0))
        .toString(),
      createdAt: o.createdAt.toISOString(),
    })),
    meta: pageMeta(total, page, pageSize),
  };
}

// ---------------------------------------------------------------------------
// Approval queue (roadmap Phase 3: vendor submissions need approval)
// ---------------------------------------------------------------------------

export async function approveBooking(
  actor: ActorContext,
  orderId: string,
  note?: string | null,
): Promise<BookingView> {
  return prisma.$transaction(async tx => {
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundError("Booking not found");
    if (!canApproveAt(actor, order.originWarehouseId)) {
      throw new AuthorizationError("Only the origin warehouse can approve this booking");
    }
    const claimed = await tx.order.updateMany({
      where: { id: orderId, approvalStatus: "PENDING", status: "SUBMITTED" },
      data: { approvalStatus: "APPROVED", approvedById: actor.userId, approvedAt: new Date(),
        approvalNote: note ?? null, status: "CONFIRMED" },
    });
    if (!claimed.count) throw new ConflictError("Booking is no longer pending");
    await tx.auditLog.create({ data: {
      actorId: actor.userId, actorRole: actor.primaryRole, warehouseId: order.originWarehouseId,
      action: "booking.approve", entityType: "Order", entityId: orderId,
      after: { approvalStatus: "APPROVED", note: note ?? null },
    } });
    await notifyUsersInTx(tx, [order.createdById], {
      category: "GENERAL", entityType: "Order", entityId: orderId,
      title: `${order.orderNumber} approved`,
      body: order.pickupMethod === "RIDER_PICKUP" ? "Pickup approved." : "Bring the parcel to the selected warehouse.",
      dedupeKey: `booking-approved:${orderId}`,
    });
    return toBookingView(await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: orderInclude }));
  });
}

export async function rejectBooking(
  actor: ActorContext,
  orderId: string,
  reason: string,
): Promise<BookingView> {
  await requirePermAudited(actor, "booking.approve", "Order");
  const existing = await prisma.order.findUnique({ where: { id: orderId }, select: { id: true } });
  if (!existing) throw new NotFoundError("Booking not found");
  // Phase 10 slice 2 (P3-6): the rejection is ONE transaction — the
  // PENDING re-check, every package cancellation, the order update
  // and the audits commit or roll back together. The previous shape
  // transitioned packages one call at a time, so a failure mid-loop
  // left packages CANCELLED under a still-PENDING order.
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM app."Order" WHERE id = ${orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({ where: { id: orderId }, include: orderInclude });
    if (!order) throw new NotFoundError("Booking not found");
    if (order.approvalStatus !== "PENDING" || order.status !== "SUBMITTED") {
      throw new ConflictError(`Booking is ${order.approvalStatus}, not PENDING`);
    }
    for (const shipment of order.shipments) {
      for (const pkg of shipment.packages) {
        if (pkg.operationalStatus === "BOOKED") {
          const transitioned = await transitionPackageInTx(tx, actor, pkg.id, "CANCELLED", {
            notes: `Booking rejected: ${reason}`,
          });
          // Mirror the package.cancel audit transitionPackage writes
          // for a standalone cancellation (inside the tx here, so it
          // commits with the rejection it belongs to). The `after`
          // status is the transition RESULT's real post-transition
          // value, not a literal — the lifecycle stays the only
          // status writer, and the Phase 3 source-scan invariant
          // (no operationalStatus literals outside it) holds.
          await tx.auditLog.create({
            data: {
              actorId: actor.userId,
              actorRole: actor.primaryRole,
              action: "package.cancel",
              entityType: "Package",
              entityId: pkg.id,
              before: { operationalStatus: pkg.operationalStatus },
              after: { operationalStatus: transitioned.pkg.operationalStatus },
            },
          });
        }
      }
    }
    await tx.order.update({
      where: { id: orderId },
      data: {
        approvalStatus: "REJECTED",
        approvalNote: reason,
        status: "CANCELLED",
        cancelReason: reason,
        cancelledAt: new Date(),
      },
    });
    await tx.auditLog.create({
      data: {
        actorId: actor.userId,
        actorRole: actor.primaryRole,
        action: "booking.reject",
        entityType: "Order",
        entityId: orderId,
        after: { approvalStatus: "REJECTED", reason },
      },
    });
  });
  const full = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: orderInclude });
  return toBookingView(full);
}

// ---------------------------------------------------------------------------
// Cancellation (rule T9: only before physical custody)
// ---------------------------------------------------------------------------

async function requireBookingWritable(actor: ActorContext, orderId: string): Promise<OrderRow> {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: orderInclude });
  if (!order) throw new NotFoundError("Booking not found");
  if (actor.permissions.has("booking.read_all")) return order;
  if (actor.vendorId && order.vendorId === actor.vendorId) return order;
  await auditAccessDenied(actor, "Order", {
    entityId: orderId,
    reason: "booking_write_out_of_scope",
  });
  if (actor.vendorId || actor.customerId) throw new NotFoundError("Booking not found");
  throw new AuthorizationError("Booking is outside your scope");
}

export async function cancelBooking(
  actor: ActorContext,
  orderId: string,
  reason: string,
): Promise<BookingView> {
  await requirePermAudited(actor, "booking.cancel", "Order");
  await requireBookingWritable(actor, orderId);
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM app."Order" WHERE id = ${orderId} FOR UPDATE`;
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: orderInclude });
    if (order.status === "CANCELLED") throw new ConflictError("Booking is already cancelled");
    const packages = order.shipments.flatMap((s) => s.packages);
    const blocking = packages.find((p) => !CANCELLABLE_STATUSES.includes(p.operationalStatus));
    if (blocking) {
      throw new ConflictError(
        `Package ${blocking.trackingId} is ${blocking.operationalStatus} — cancellation is only possible before pickup (DRAFT / BOOKED / PICKUP_ASSIGNED)`,
      );
    }
    for (const pkg of packages.sort((a, b) => a.id.localeCompare(b.id))) {
      await lockPackageRow(tx, pkg.id);
      const result = await transitionPackageInTx(tx, actor, pkg.id, "CANCELLED", { notes: reason });
      await tx.deliveryAssignment.updateMany({
        where: { packageId: pkg.id, kind: "PICKUP", status: { in: ["PENDING", "ACCEPTED"] } },
        data: { status: "CANCELLED", failureNote: reason, completedAt: new Date(), version: { increment: 1 } },
      });
      await tx.auditLog.create({ data: {
        actorId: actor.userId, actorRole: actor.primaryRole, entityType: "Package",
        action: "package.cancel", entityId: pkg.id,
        before: { operationalStatus: pkg.operationalStatus },
        after: { operationalStatus: result.pkg.operationalStatus },
      } });
    }
    await tx.order.update({
      where: { id: orderId },
      data: {
        status: "CANCELLED",
        cancelRequestedById: actor.userId,
        cancelApprovedById: actor.permissions.has("booking.approve") ? actor.userId : null,
        cancelReason: reason,
        cancelStage: packages[0]?.operationalStatus ?? null,
        cancelledAt: new Date(),
      },
    });
    await tx.auditLog.create({
      data: {
        actorId: actor.userId,
        actorRole: actor.primaryRole,
        action: "booking.cancel",
        entityType: "Order",
        entityId: orderId,
        after: { reason, packagesCancelled: packages.length },
      },
    });
  });
  return getBooking(actor, orderId);
}

// ---------------------------------------------------------------------------
// Corrections (booking stage only — lifecycle doc §5)
// ---------------------------------------------------------------------------

export const updateBookingSchema = z
  .object({
    recipientName: z.string().min(2).max(160).optional(),
    recipientPhone: z.string().min(7).max(24).optional(),
    deliveryAddress: z.string().min(3).max(300).optional(),
    deliveryCity: z.string().min(2).max(120).optional(),
    landmark: z.string().max(200).optional().nullable(),
    // Delivery pin correction: omit both to keep the current pin,
    // send both to set/replace it, send both null to clear it.
    deliveryLatitude: z.number().min(-90).max(90).optional().nullable(),
    deliveryLongitude: z.number().min(-180).max(180).optional().nullable(),
    deliveryInstructions: z.string().max(1000).optional().nullable(),
    notes: z.string().max(1000).optional().nullable(),
    scheduledAt: z.string().datetime().optional().nullable(),
  })
  .refine(
    (data) =>
      (data.deliveryLatitude === undefined) ===
        (data.deliveryLongitude === undefined) &&
      (data.deliveryLatitude == null) === (data.deliveryLongitude == null),
    {
      message:
        "Delivery latitude and longitude must be set together (or both left empty)",
      path: ["deliveryLatitude"],
    },
  );
export type UpdateBookingInput = z.infer<typeof updateBookingSchema>;

export async function updateBooking(
  actor: ActorContext,
  orderId: string,
  input: UpdateBookingInput,
): Promise<BookingView> {
  await requirePermAudited(actor, "booking.update", "Order");
  const data = parse(updateBookingSchema, input);
  const order = await requireBookingWritable(actor, orderId);
  const packages = order.shipments.flatMap((s) => s.packages);
  if (data.deliveryCity !== undefined && packages.some(p => p.deliveryLocalLevelId && p.deliveryCity !== data.deliveryCity)) {
    throw new DomainValidationError("Create a new booking to change the routed municipality.");
  }
  const blocking = packages.find((p) => !EDITABLE_STATUSES.includes(p.operationalStatus));
  if (blocking) {
    throw new ConflictError(
      `Package ${blocking.trackingId} is ${blocking.operationalStatus} — booking corrections are only possible before pickup`,
    );
  }
  await prisma.$transaction(async (tx) => {
    // A pickup or cancellation can win after the preflight above.
    await tx.$queryRaw`SELECT id FROM app."Order" WHERE id = ${orderId} FOR UPDATE`;
    const current = await tx.$queryRaw<{ operationalStatus: string }[]>`
      SELECT "operationalStatus" FROM app."Package"
      WHERE "orderId" = ${orderId} ORDER BY id FOR UPDATE`;
    if (current.some(pkg => !EDITABLE_STATUSES.includes(pkg.operationalStatus))) {
      throw new ConflictError("Booking changed. Refresh before editing.");
    }
    await tx.order.update({
      where: { id: orderId },
      data: {
        ...(data.deliveryInstructions !== undefined
          ? { deliveryInstructions: data.deliveryInstructions }
          : {}),
        ...(data.notes !== undefined ? { notes: data.notes } : {}),
        ...(data.scheduledAt !== undefined
          ? { scheduledAt: data.scheduledAt ? new Date(data.scheduledAt) : null }
          : {}),
      },
    });
    if (
      data.recipientName !== undefined ||
      data.recipientPhone !== undefined ||
      data.deliveryAddress !== undefined ||
      data.deliveryCity !== undefined ||
      data.landmark !== undefined ||
      data.deliveryLatitude !== undefined
    ) {
      await tx.package.updateMany({
        where: { orderId },
        data: {
          ...(data.recipientName !== undefined ? { recipientName: data.recipientName } : {}),
          ...(data.recipientPhone !== undefined ? { recipientPhone: data.recipientPhone } : {}),
          ...(data.deliveryAddress !== undefined ? { deliveryAddress: data.deliveryAddress } : {}),
          ...(data.deliveryCity !== undefined ? { deliveryCity: data.deliveryCity } : {}),
          ...(data.landmark !== undefined ? { landmark: data.landmark } : {}),
          ...(data.deliveryLatitude !== undefined
            ? {
                deliveryLatitude:
                  data.deliveryLatitude != null
                    ? new Prisma.Decimal(data.deliveryLatitude)
                    : null,
                deliveryLongitude:
                  data.deliveryLongitude != null
                    ? new Prisma.Decimal(data.deliveryLongitude)
                    : null,
              }
            : {}),
        },
      });
    }
  });
  await prisma.auditLog.create({
    data: {
      actorId: actor.userId,
      actorRole: actor.primaryRole,
      action: "booking.update",
      entityType: "Order",
      entityId: orderId,
      after: { fields: Object.keys(data) },
    },
  });
  return getBooking(actor, orderId);
}

/** 15s admin list cache — see list-cache.ts (TTL-only staleness). */
export async function listBookings(
  ...args: Parameters<typeof listBookingsUncached>
): ReturnType<typeof listBookingsUncached> {
  return cachedAdminList(args[0], "bookings", args[1] ?? {}, () =>
    listBookingsUncached(...args),
  );
}
