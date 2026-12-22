import "server-only";

import { Prisma } from "@prisma/client";
import { z } from "zod";

import { prisma } from "@/lib/db/prisma";
import {
  AuthorizationError,
  hasPermission,
  type ActorContext,
} from "@/lib/auth/actor";
import { DomainValidationError, NotFoundError } from "@/lib/errors";
import {
  INCIDENT_OPEN_STATUSES,
  TICKET_OPEN_STATUSES,
} from "@/lib/operations/domain";
import {
  bigintToString,
  enumerateDays,
  percent,
  resolveReportRange,
  type ReportRange,
} from "@/lib/reports/domain";
import { balanceFromSums } from "@/server/services/finance-ledger";
import { forEachOpenInvoiceBatch } from "@/server/services/finance-overview";
import { invoicePaidComponentsBatch } from "@/server/services/invoices";
import {
  auditAccessDenied,
  parse,
  requirePermAudited,
} from "@/server/services/scoping";

/**
 * ReportingService (Phase 9 — docs/implementation-roadmap.md Phase 9,
 * docs/api-reference.md §16). Every figure is an aggregation over the
 * real operational tables written by Phases 3–8 — no cached totals,
 * no mock numbers. Definitions are fixed here so the dashboards, the
 * API and the CSV export can never disagree:
 *
 *  - Bookings/packages are attributed to the ORIGIN warehouse
 *    (Shipment.originWarehouseId); deliveries and their COD to the
 *    DELIVERY warehouse (DeliveryBatch.warehouseId); a rider's COD to
 *    the collecting rider (DeliveryCodCollection.collectedById).
 *  - "Delivered" always means a live ProofOfDelivery row
 *    (supersededById IS NULL) and its deliveredAt timestamp.
 *  - A failed attempt is a DeliveryAttempt with result <> DELIVERED.
 *  - Return rate = return requests created in the period ÷ packages
 *    delivered in the period. Vendor delivery success rate =
 *    delivered ÷ (delivered + completed returns) of the period.
 *  - Date ranges are Asia/Kathmandu days, both ends inclusive
 *    (src/lib/reports/domain.ts).
 *
 * Scope law (matrix §4): the scope predicate is composed INTO every
 * query (Prisma where / SQL WHERE), never applied to results in
 * memory. A warehouse filter outside the actor's memberships is an
 * audited denial, not an empty report. Finance holders of
 * report.read_all see FINANCIAL reports only (matrix footnote 32) —
 * operational reports deny them, audited.
 */

// ---------------------------------------------------------------------------
// Filters + range
// ---------------------------------------------------------------------------

export const reportFiltersSchema = z.object({
  from: z.string().max(10).optional().nullable(),
  to: z.string().max(10).optional().nullable(),
  warehouseId: z.string().uuid().optional().nullable(),
  vendorId: z.string().uuid().optional().nullable(),
  driverId: z.string().uuid().optional().nullable(),
  serviceId: z.string().uuid().optional().nullable(),
  district: z.string().max(120).optional().nullable(),
  status: z.string().max(40).optional().nullable(),
  paymentStatus: z.string().max(40).optional().nullable(),
});
export type ReportFiltersInput = z.input<typeof reportFiltersSchema>;
export type ReportFilters = z.output<typeof reportFiltersSchema>;

function parseFilters(input: unknown): ReportFilters {
  return parse(reportFiltersSchema, input ?? {});
}

function parseRange(filters: ReportFilters): ReportRange {
  try {
    return resolveReportRange(filters.from, filters.to);
  } catch (error) {
    throw new DomainValidationError(
      error instanceof Error ? error.message : "Invalid report range",
    );
  }
}

function inRange(range: ReportRange): { gte: Date; lt: Date } {
  return { gte: range.fromUtc, lt: range.toUtc };
}

function rangeEcho(range: ReportRange) {
  return { from: range.fromDate, to: range.toDate, timeZone: "Asia/Kathmandu" };
}

// ---------------------------------------------------------------------------
// Scope resolution
// ---------------------------------------------------------------------------

/** Finance-only holders of report.read_all (matrix footnote 32). */
export function isFinanceOnlyReader(actor: ActorContext): boolean {
  return (
    actor.roles.includes("FINANCE") &&
    !actor.roles.includes("ADMIN") &&
    !actor.roles.includes("SUPER_ADMIN")
  );
}

async function requireOperationalReportAll(
  actor: ActorContext,
  entityType: string,
): Promise<void> {
  await requirePermAudited(actor, "report.read_all", entityType);
  if (isFinanceOnlyReader(actor)) {
    await auditAccessDenied(actor, entityType, {
      reason: "finance_reports_only",
    });
    throw new AuthorizationError(
      "Finance accounts can read financial reports only",
    );
  }
}

/**
 * Resolve the warehouse set a report may cover.
 * Returns null for "no warehouse restriction" (company-wide readers),
 * otherwise the explicit warehouse id list (possibly empty).
 */
async function resolveWarehouseScope(
  actor: ActorContext,
  requestedId: string | null | undefined,
  entityType: string,
): Promise<string[] | null> {
  if (hasPermission(actor, "report.read_all") && !isFinanceOnlyReader(actor)) {
    return requestedId ? [requestedId] : null;
  }
  if (hasPermission(actor, "report.read_warehouse")) {
    if (requestedId) {
      if (!actor.warehouseIds.includes(requestedId)) {
        await auditAccessDenied(actor, entityType, {
          warehouseId: requestedId,
          reason: "warehouse_scope_other_warehouse_report",
        });
        throw new AuthorizationError(
          "Warehouse reports cover only your own warehouses",
        );
      }
      return [requestedId];
    }
    return [...actor.warehouseIds];
  }
  // Neither permission: audited denial via the standard helper.
  await requirePermAudited(actor, "report.read_warehouse", entityType);
  return null; // unreachable — requirePermAudited threw
}

/** Vendor scope: a vendor actor is pinned to their own vendor id. */
async function resolveVendorScope(
  actor: ActorContext,
  requestedId: string | null | undefined,
  entityType: string,
): Promise<string | null> {
  if (actor.vendorId) {
    if (requestedId && requestedId !== actor.vendorId) {
      await auditAccessDenied(actor, entityType, {
        entityId: requestedId,
        reason: "vendor_scope_other_vendor_report",
      });
      throw new AuthorizationError("Vendors can only read their own reports");
    }
    return actor.vendorId;
  }
  return requestedId ?? null;
}

// ---------------------------------------------------------------------------
// Overview (api-reference §16: GET /api/reports/overview)
// ---------------------------------------------------------------------------

export interface OverviewReport {
  range: { from: string; to: string; timeZone: string };
  generatedAt: string;
  bookings: number;
  packagesBooked: number;
  delivered: number;
  deliveryAttempts: number;
  failedAttempts: number;
  avgDeliveryMinutes: number | null;
  deliveredWithExpected: number;
  lateDeliveries: number;
  onTimePercent: number | null;
  returnsCreated: number;
  returnRatePercent: number | null;
  packagesByStatus: { status: string; count: number }[];
  dailySeries: { date: string; bookings: number; delivered: number }[];
  invoiced: { count: number; totalPaisa: string };
  paymentsReceived: { count: number; totalPaisa: string };
  outstanding: { openInvoices: number; outstandingPaisa: string };
  cod: {
    expectedPaisa: string;
    collectedPaisa: string;
    outstandingWithRidersPaisa: string;
  };
  incidents: { created: number; open: number; byCategory: { category: string; count: number }[] };
  tickets: { created: number; open: number; byCategory: { category: string; count: number }[] };
}

/**
 * Run `fn` over `items` in small sequential batches. Report
 * row-builders fan out ~10-16 parallel queries per row; an unbounded
 * Promise.all over every vendor/warehouse/driver starves the Prisma
 * connection pool once the row count grows (observed as pool-timeout
 * failures in the vendor report). Batches of 2 bound the in-flight
 * queries while keeping the results identical and in input order.
 */
async function mapInBatches<T, R>(
  items: T[],
  batchSize: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    out.push(...(await Promise.all(batch.map(fn))));
  }
  return out;
}

export async function getOverviewReport(
  actor: ActorContext,
  input: unknown,
): Promise<OverviewReport> {
  await requireOperationalReportAll(actor, "Report");
  const filters = parseFilters(input);
  const range = parseRange(filters);
  const span = inRange(range);

  // Booking-side scope: origin warehouse / vendor / service / district.
  const orderWhere: Prisma.OrderWhereInput = {
    AND: [
      { createdAt: span },
      ...(filters.warehouseId ? [{ originWarehouseId: filters.warehouseId }] : []),
      ...(filters.vendorId ? [{ vendorId: filters.vendorId }] : []),
      ...(filters.district ? [{ destinationDistrict: filters.district }] : []),
    ],
  };
  const shipmentScope: Prisma.ShipmentWhereInput = {
    AND: [
      ...(filters.warehouseId ? [{ originWarehouseId: filters.warehouseId }] : []),
      ...(filters.serviceId ? [{ shippingServiceId: filters.serviceId }] : []),
      ...(filters.vendorId || filters.district
        ? [
            {
              order: {
                AND: [
                  ...(filters.vendorId ? [{ vendorId: filters.vendorId }] : []),
                  ...(filters.district
                    ? [{ destinationDistrict: filters.district }]
                    : []),
                ],
              },
            },
          ]
        : []),
    ],
  };
  const packageScope: Prisma.PackageWhereInput =
    shipmentScope.AND && (shipmentScope.AND as unknown[]).length > 0
      ? { shipment: shipmentScope }
      : {};

  // Delivery-side scope: delivery warehouse (batch) / driver.
  const assignmentScope: Prisma.DeliveryAssignmentWhereInput = {
    AND: [
      ...(filters.driverId ? [{ driverId: filters.driverId }] : []),
      ...(filters.warehouseId ? [{ batch: { warehouseId: filters.warehouseId } }] : []),
    ],
  };
  const attemptWhere: Prisma.DeliveryAttemptWhereInput = {
    AND: [
      { attemptedAt: span },
      ...(Object.keys(packageScope).length > 0 ? [{ package: packageScope }] : []),
      ...((assignmentScope.AND as unknown[]).length > 0
        ? [{ assignment: assignmentScope }]
        : []),
    ],
  };

  const [
    bookings,
    packagesBooked,
    attemptGroups,
    returnsCreated,
    statusGroups,
    invoicedAgg,
    paymentsAgg,
    codAgg,
    incidentsOpen,
    incidentGroups,
    ticketsOpen,
    ticketGroups,
  ] = await Promise.all([
    prisma.order.count({ where: orderWhere }),
    prisma.package.count({
      where: { AND: [{ createdAt: span }, ...(Object.keys(packageScope).length > 0 ? [packageScope] : [])] },
    }),
    // One groupBy replaces attempts + failedAttempts counts.
    prisma.deliveryAttempt.groupBy({
      by: ["result"],
      where: attemptWhere,
      _count: { _all: true },
    }),
    prisma.returnRequest.count({
      where: {
        AND: [
          { createdAt: span },
          ...(filters.warehouseId ? [{ warehouseId: filters.warehouseId }] : []),
          ...(filters.vendorId ? [{ order: { vendorId: filters.vendorId } }] : []),
        ],
      },
    }),
    prisma.package.groupBy({
      by: ["operationalStatus"],
      where: {
        AND: [
          ...(filters.status ? [{ operationalStatus: filters.status }] : []),
          ...(filters.warehouseId ? [{ currentWarehouseId: filters.warehouseId }] : []),
          ...(Object.keys(packageScope).length > 0 ? [packageScope] : []),
        ],
      },
      _count: { _all: true },
      orderBy: { operationalStatus: "asc" },
    }),
    prisma.invoice.aggregate({
      where: {
        AND: [
          { issuedAt: span },
          { status: { not: "CANCELLED" } },
          ...(filters.vendorId ? [{ vendorId: filters.vendorId }] : []),
        ],
      },
      _sum: { totalPaisa: true },
      _count: { _all: true },
    }),
    prisma.payment.aggregate({
      where: {
        AND: [
          { createdAt: span },
          { status: "PAID" },
          ...(filters.vendorId ? [{ payerVendorId: filters.vendorId }] : []),
        ],
      },
      _sum: { amountPaisa: true },
      _count: { _all: true },
    }),
    prisma.deliveryCodCollection.aggregate({
      where: {
        AND: [
          { collectedAt: span },
          ...(filters.vendorId ? [{ shipment: { order: { vendorId: filters.vendorId } } }] : []),
          ...(filters.driverId
            ? [{ assignment: { driverId: filters.driverId } }]
            : []),
          ...(filters.warehouseId ? [{ batch: { warehouseId: filters.warehouseId } }] : []),
          ...(filters.paymentStatus
            ? [{ package: { paymentStatus: filters.paymentStatus } }]
            : []),
        ],
      },
      _sum: { expectedPaisa: true, collectedPaisa: true },
    }),
    prisma.incident.count({ where: { status: { in: [...INCIDENT_OPEN_STATUSES] } } }),
    prisma.incident.groupBy({
      by: ["category"],
      where: { createdAt: span },
      _count: { _all: true },
      orderBy: { category: "asc" },
    }),
    prisma.supportTicket.count({ where: { status: { in: [...TICKET_OPEN_STATUSES] } } }),
    prisma.supportTicket.groupBy({
      by: ["category"],
      where: { createdAt: span },
      _count: { _all: true },
      orderBy: { category: "asc" },
    }),
  ]);

  const attempts = attemptGroups.reduce((sum, g) => sum + g._count._all, 0);
  const failedAttempts = attemptGroups
    .filter((g) => g.result !== "DELIVERED")
    .reduce((sum, g) => sum + g._count._all, 0);
  const incidentsCreated = incidentGroups.reduce((sum, g) => sum + g._count._all, 0);
  const ticketsCreated = ticketGroups.reduce((sum, g) => sum + g._count._all, 0);

  // Outstanding (snapshot): the Phase 7 derivation, reused verbatim so
  // the dashboard can never disagree with the finance records.
  let outstandingPaisa = BigInt(0);

  // Delivery performance (delivered / late / average book-to-door
  // minutes) in one SQL aggregation — the scope predicates are bound
  // parameters inside the WHERE, exactly like the Prisma queries.
  const conditions: Prisma.Sql[] = [
    Prisma.sql`pod."supersededById" IS NULL`,
    Prisma.sql`pod."deliveredAt" >= ${range.fromUtc}`,
    Prisma.sql`pod."deliveredAt" < ${range.toUtc}`,
  ];
  if (filters.vendorId) conditions.push(Prisma.sql`o."vendorId" = ${filters.vendorId}`);
  if (filters.district) conditions.push(Prisma.sql`o."destinationDistrict" = ${filters.district}`);
  if (filters.warehouseId) {
    // Deliveries attribute to the DELIVERY (batch) warehouse only —
    // the stated rule in the header. Also pushing the origin
    // warehouse made the overview's delivered count disagree with
    // the warehouse report and with this payload's own COD section
    // under a warehouse filter (Phase 9 review P9-R6).
    conditions.push(Prisma.sql`b."warehouseId" = ${filters.warehouseId}`);
  }
  if (filters.serviceId) conditions.push(Prisma.sql`s."shippingServiceId" = ${filters.serviceId}`);
  if (filters.driverId) conditions.push(Prisma.sql`a."driverId" = ${filters.driverId}`);
  const codConditions: Prisma.Sql[] = [Prisma.sql`TRUE`];
  if (filters.vendorId) codConditions.push(Prisma.sql`o."vendorId" = ${filters.vendorId}`);
  if (filters.driverId) codConditions.push(Prisma.sql`a."driverId" = ${filters.driverId}`);
  if (filters.warehouseId) codConditions.push(Prisma.sql`b."warehouseId" = ${filters.warehouseId}`);
  // Speed round 2: the five tail reads (invoice paid components,
  // delivery performance, both daily series, COD owed) are
  // independent — one concurrent wave instead of five sequential
  // EU->Singapore round trips.
  const [openInvoiceScan, perfRows, bookingSeries, deliveredSeries, codOwedRows] =
    await Promise.all([
      // Bounded open-invoice scan (500-row cursor batches, exact
      // totals) instead of loading every open invoice + one giant
      // paid-components IN (...) into memory.
      (async () => {
        let outstanding = BigInt(0);
        const count = await forEachOpenInvoiceBatch(
          {
            AND: [
              { status: { in: ["ISSUED", "PARTIALLY_PAID"] } },
              ...(filters.vendorId ? [{ vendorId: filters.vendorId }] : []),
            ],
          },
          async (batch) => {
            const paidByInvoice = await invoicePaidComponentsBatch(
              prisma,
              batch.map((invoice) => invoice.id),
            );
            for (const invoice of batch) {
              const paid = paidByInvoice.get(invoice.id);
              const due = invoice.totalPaisa - (paid?.totalPaidPaisa ?? BigInt(0));
              if (due > BigInt(0)) outstanding += due;
            }
          },
        );
        return { count, outstanding };
      })(),
      prisma.$queryRaw<

    {
      delivered: number;
      with_expected: number;
      late: number;
      avg_minutes: number | null;
    }[]
  >`
    SELECT
      count(*)::int AS delivered,
      count(*) FILTER (WHERE s."expectedDeliveryAt" IS NOT NULL)::int AS with_expected,
      count(*) FILTER (
        WHERE s."expectedDeliveryAt" IS NOT NULL AND pod."deliveredAt" > s."expectedDeliveryAt"
      )::int AS late,
      (AVG(EXTRACT(EPOCH FROM (pod."deliveredAt" - p."createdAt"))) / 60.0)::float8 AS avg_minutes
    FROM "app"."ProofOfDelivery" pod
    JOIN "app"."Package" p ON p."id" = pod."packageId"
    JOIN "app"."Shipment" s ON s."id" = p."shipmentId"
    JOIN "app"."Order" o ON o."id" = p."orderId"
    JOIN "app"."DeliveryAssignment" a ON a."id" = pod."assignmentId"
    LEFT JOIN "app"."DeliveryBatch" b ON b."id" = a."batchId"
    WHERE ${Prisma.join(conditions, " AND ")}
  `,

  // Daily series (Kathmandu days, zero-filled): two grouped SQL
  // queries merged by date string. Bucketing (Phase 9 review
  // P9-R1): the timestamp columns are naive TIMESTAMP(3) holding
  // UTC wall-clock, so the Kathmandu day is the double conversion
  // (ts AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kathmandu' — a
  // single AT TIME ZONE on a naive value INTERPRETS it as Kathmandu
  // time instead of converting, shifting everything booked or
  // delivered between 00:00 and 11:30 NPT onto the previous day.
      prisma.$queryRaw<{ day: string; n: number }[]>`
    SELECT to_char(date_trunc('day', ("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kathmandu'), 'YYYY-MM-DD') AS day,
           count(*)::int AS n
    FROM "app"."Order"
    WHERE "createdAt" >= ${range.fromUtc} AND "createdAt" < ${range.toUtc}
      ${filters.warehouseId ? Prisma.sql`AND "originWarehouseId" = ${filters.warehouseId}` : Prisma.empty}
      ${filters.vendorId ? Prisma.sql`AND "vendorId" = ${filters.vendorId}` : Prisma.empty}
      ${filters.district ? Prisma.sql`AND "destinationDistrict" = ${filters.district}` : Prisma.empty}
    GROUP BY 1
  `,
      prisma.$queryRaw<{ day: string; n: number }[]>`
    SELECT to_char(date_trunc('day', (pod."deliveredAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kathmandu'), 'YYYY-MM-DD') AS day,
           count(*)::int AS n
    FROM "app"."ProofOfDelivery" pod
    JOIN "app"."Package" p ON p."id" = pod."packageId"
    JOIN "app"."Shipment" s ON s."id" = p."shipmentId"
    JOIN "app"."Order" o ON o."id" = p."orderId"
    JOIN "app"."DeliveryAssignment" a ON a."id" = pod."assignmentId"
    LEFT JOIN "app"."DeliveryBatch" b ON b."id" = a."batchId"
    WHERE ${Prisma.join(conditions, " AND ")}
    GROUP BY 1
  `,

  // COD still owed by riders (snapshot): collected minus the portion
  // finance has verified into clearing — the same derivation as the
  // Phase 7 rider position, summed over every collection. One SQL
  // aggregate (performance audit C4) instead of loading every
  // collection ever into memory; CodRemittanceLine.codCollectionId
  // is unique, so the LEFT JOIN cannot fan out. Filters mirror the
  // previous Prisma where exactly (vendor via shipment order,
  // driver via assignment, warehouse via batch).
      prisma.$queryRaw<{ outstanding: bigint }[]>`
    SELECT COALESCE(SUM(
      c."collectedPaisa" - CASE
        WHEN r."status" = 'VERIFIED'
          OR (r."status" = 'CLOSED' AND r."resolution" = 'ACCEPTED_COUNTED')
        THEN COALESCE(l."verifiedPaisa", 0)
        ELSE 0
      END
    ), 0)::bigint AS outstanding
    FROM "app"."DeliveryCodCollection" c
    LEFT JOIN "app"."CodRemittanceLine" l ON l."codCollectionId" = c."id"
    LEFT JOIN "app"."CodRemittance" r ON r."id" = l."remittanceId"
    JOIN "app"."Shipment" s ON s."id" = c."shipmentId"
    JOIN "app"."Order" o ON o."id" = s."orderId"
    JOIN "app"."DeliveryAssignment" a ON a."id" = c."assignmentId"
    LEFT JOIN "app"."DeliveryBatch" b ON b."id" = c."batchId"
    WHERE ${Prisma.join(codConditions, " AND ")}
  `,
    ]);

  outstandingPaisa = openInvoiceScan.outstanding;
  const perf = perfRows[0] ?? { delivered: 0, with_expected: 0, late: 0, avg_minutes: null };
  const delivered = perf.delivered;
  const bookingsByDay = new Map(bookingSeries.map((r) => [r.day, r.n]));
  const deliveredByDay = new Map(deliveredSeries.map((r) => [r.day, r.n]));
  const dailySeries = enumerateDays(range.fromDate, range.toDate).map((date) => ({
    date,
    bookings: bookingsByDay.get(date) ?? 0,
    delivered: deliveredByDay.get(date) ?? 0,
  }));
  const outstandingWithRiders = codOwedRows[0]?.outstanding ?? BigInt(0);

  return {
    range: rangeEcho(range),
    generatedAt: new Date().toISOString(),
    bookings,
    packagesBooked,
    delivered,
    deliveryAttempts: attempts,
    failedAttempts,
    avgDeliveryMinutes:
      perf.avg_minutes === null ? null : Math.round(perf.avg_minutes * 10) / 10,
    deliveredWithExpected: perf.with_expected,
    lateDeliveries: perf.late,
    onTimePercent: percent(perf.with_expected - perf.late, perf.with_expected),
    returnsCreated,
    returnRatePercent: percent(returnsCreated, delivered),
    packagesByStatus: statusGroups.map((g) => ({
      status: g.operationalStatus,
      count: g._count._all,
    })),
    dailySeries,
    invoiced: {
      count: invoicedAgg._count._all,
      totalPaisa: bigintToString(invoicedAgg._sum.totalPaisa),
    },
    paymentsReceived: {
      count: paymentsAgg._count._all,
      totalPaisa: bigintToString(paymentsAgg._sum.amountPaisa),
    },
    outstanding: {
      openInvoices: openInvoiceScan.count,
      outstandingPaisa: outstandingPaisa.toString(),
    },
    cod: {
      expectedPaisa: bigintToString(codAgg._sum.expectedPaisa),
      collectedPaisa: bigintToString(codAgg._sum.collectedPaisa),
      outstandingWithRidersPaisa: outstandingWithRiders.toString(),
    },
    incidents: {
      created: incidentsCreated,
      open: incidentsOpen,
      byCategory: incidentGroups.map((g) => ({ category: g.category, count: g._count._all })),
    },
    tickets: {
      created: ticketsCreated,
      open: ticketsOpen,
      byCategory: ticketGroups.map((g) => ({ category: g.category, count: g._count._all })),
    },
  };
}

// ---------------------------------------------------------------------------
// Daily operational summary (GET /api/reports/daily?date=)
// ---------------------------------------------------------------------------

export interface DailyReport {
  date: string;
  timeZone: string;
  bookings: number;
  packagesReceived: number;
  transfersDispatched: number;
  packagesDispatched: number;
  delivered: number;
  failedAttempts: number;
  returnsRequested: number;
  codCollectedPaisa: string;
  /** Present only for company-wide readers — invoices carry no
   *  warehouse attribution, so a warehouse-scoped daily omits them. */
  invoicedTotalPaisa: string | null;
}

export async function getDailyReport(
  actor: ActorContext,
  input: unknown,
): Promise<DailyReport> {
  const filters = parseFilters(input);
  const date = filters.from ?? filters.to ?? undefined;
  let range: ReportRange;
  try {
    range = resolveReportRange(date ?? null, date ?? null);
  } catch (error) {
    throw new DomainValidationError(
      error instanceof Error ? error.message : "Invalid date",
    );
  }
  const warehouseIds = await resolveWarehouseScope(actor, filters.warehouseId, "Report");
  const span = inRange(range);
  const warehouseIn = warehouseIds ? { in: warehouseIds } : undefined;

  const [
    bookings,
    packagesReceived,
    transfersDispatched,
    packagesDispatched,
    delivered,
    failedAttempts,
    returnsRequested,
    codAgg,
    invoicedAgg,
  ] = await Promise.all([
    prisma.order.count({
      where: {
        AND: [
          { createdAt: span },
          ...(warehouseIds ? [{ originWarehouseId: warehouseIn }] : []),
        ],
      },
    }),
    prisma.inventoryRecord.count({
      where: {
        AND: [
          { receivedAt: span },
          ...(warehouseIds ? [{ warehouseId: warehouseIn }] : []),
        ],
      },
    }),
    prisma.transfer.count({
      where: {
        AND: [
          { dispatchedAt: span },
          ...(warehouseIds ? [{ originWarehouseId: warehouseIn }] : []),
        ],
      },
    }),
    prisma.transferItem.count({
      where: {
        transfer: {
          AND: [
            { dispatchedAt: span },
            ...(warehouseIds ? [{ originWarehouseId: warehouseIn }] : []),
          ],
        },
      },
    }),
    prisma.proofOfDelivery.count({
      where: {
        AND: [
          { deliveredAt: span },
          { supersededById: null },
          ...(warehouseIds
            ? [{ assignment: { batch: { warehouseId: warehouseIn } } }]
            : []),
        ],
      },
    }),
    prisma.deliveryAttempt.count({
      where: {
        AND: [
          { attemptedAt: span },
          { result: { not: "DELIVERED" } },
          ...(warehouseIds
            ? [{ assignment: { batch: { warehouseId: warehouseIn } } }]
            : []),
        ],
      },
    }),
    prisma.returnRequest.count({
      where: {
        AND: [
          { createdAt: span },
          ...(warehouseIds ? [{ warehouseId: warehouseIn }] : []),
        ],
      },
    }),
    prisma.deliveryCodCollection.aggregate({
      where: {
        AND: [
          { collectedAt: span },
          ...(warehouseIds ? [{ batch: { warehouseId: warehouseIn } }] : []),
        ],
      },
      _sum: { collectedPaisa: true },
    }),
    warehouseIds === null
      ? prisma.invoice.aggregate({
          where: { AND: [{ issuedAt: span }, { status: { not: "CANCELLED" } }] },
          _sum: { totalPaisa: true },
        })
      : Promise.resolve(null),
  ]);

  return {
    date: range.fromDate,
    timeZone: "Asia/Kathmandu",
    bookings,
    packagesReceived,
    transfersDispatched,
    packagesDispatched,
    delivered,
    failedAttempts,
    returnsRequested,
    codCollectedPaisa: bigintToString(codAgg._sum.collectedPaisa),
    invoicedTotalPaisa: invoicedAgg
      ? bigintToString(invoicedAgg._sum.totalPaisa)
      : null,
  };
}

// ---------------------------------------------------------------------------
// Warehouse reports (Part 18.2)
// ---------------------------------------------------------------------------

export interface WarehouseReportRow {
  warehouseId: string;
  code: string;
  name: string;
  received: number;
  transfersDispatched: number;
  packagesDispatched: number;
  transfersArrived: number;
  delivered: number;
  failedAttempts: number;
  currentInventory: number;
  capacityPackages: number | null;
  capacityUtilisationPercent: number | null;
  aging: { days0to2: number; days3to7: number; days8to14: number; over14: number };
  damagedInStock: number;
  receivingDiscrepancies: number;
  returnsRequested: number;
  incidentsCreated: number;
  staffReceiving: { userId: string; fullName: string; received: number }[];
}

export interface WarehouseReport {
  range: { from: string; to: string; timeZone: string };
  generatedAt: string;
  rows: WarehouseReportRow[];
}

export async function getWarehouseReport(
  actor: ActorContext,
  input: unknown,
): Promise<WarehouseReport> {
  const filters = parseFilters(input);
  const range = parseRange(filters);
  const span = inRange(range);
  const scopeIds = await resolveWarehouseScope(actor, filters.warehouseId, "Warehouse");

  const warehouses = await prisma.warehouse.findMany({
    where: scopeIds ? { id: { in: scopeIds } } : {},
    select: { id: true, code: true, name: true, capacityPackages: true },
    orderBy: { code: "asc" },
  });

  const now = new Date();
  const ageStart = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

  const staffNameIds = new Set<string>();
  const rows = await mapInBatches(warehouses, 2, async (warehouse) => {
      const w = warehouse.id;
      const [
        received,
        transfersDispatched,
        packagesDispatched,
        transfersArrived,
        delivered,
        failedAttempts,
        currentInventory,
        aging0to2,
        aging3to7,
        aging8to14,
        agingOver14,
        damagedInStock,
        receivingDiscrepancies,
        returnsRequested,
        incidentsCreated,
        staffGroups,
      ] = await Promise.all([
        prisma.inventoryRecord.count({ where: { warehouseId: w, receivedAt: span } }),
        prisma.transfer.count({
          where: { originWarehouseId: w, dispatchedAt: span },
        }),
        prisma.transferItem.count({
          where: { transfer: { originWarehouseId: w, dispatchedAt: span } },
        }),
        prisma.transfer.count({
          where: { destinationWarehouseId: w, arrivedAt: span },
        }),
        prisma.proofOfDelivery.count({
          where: {
            deliveredAt: span,
            supersededById: null,
            assignment: { batch: { warehouseId: w } },
          },
        }),
        prisma.deliveryAttempt.count({
          where: {
            attemptedAt: span,
            result: { not: "DELIVERED" },
            assignment: { batch: { warehouseId: w } },
          },
        }),
        prisma.inventoryRecord.count({ where: { warehouseId: w, releasedAt: null } }),
        prisma.inventoryRecord.count({
          where: { warehouseId: w, releasedAt: null, receivedAt: { gte: ageStart(2) } },
        }),
        prisma.inventoryRecord.count({
          where: {
            warehouseId: w,
            releasedAt: null,
            receivedAt: { gte: ageStart(7), lt: ageStart(2) },
          },
        }),
        prisma.inventoryRecord.count({
          where: {
            warehouseId: w,
            releasedAt: null,
            receivedAt: { gte: ageStart(14), lt: ageStart(7) },
          },
        }),
        prisma.inventoryRecord.count({
          where: { warehouseId: w, releasedAt: null, receivedAt: { lt: ageStart(14) } },
        }),
        prisma.inventoryRecord.count({
          where: { warehouseId: w, releasedAt: null, package: { condition: "DAMAGED" } },
        }),
        prisma.transferItem.count({
          where: {
            itemStatus: { in: ["MISSING", "DAMAGED"] },
            receivedAt: span,
            transfer: { destinationWarehouseId: w },
          },
        }),
        prisma.returnRequest.count({ where: { warehouseId: w, createdAt: span } }),
        prisma.incident.count({ where: { warehouseId: w, createdAt: span } }),
        prisma.inventoryRecord.groupBy({
          by: ["receivedById"],
          where: { warehouseId: w, receivedAt: span },
          _count: { _all: true },
          orderBy: { receivedById: "asc" },
        }),
      ]);
      for (const group of staffGroups) staffNameIds.add(group.receivedById);
      return {
        warehouse,
        received,
        transfersDispatched,
        packagesDispatched,
        transfersArrived,
        delivered,
        failedAttempts,
        currentInventory,
        aging: {
          days0to2: aging0to2,
          days3to7: aging3to7,
          days8to14: aging8to14,
          over14: agingOver14,
        },
        damagedInStock,
        receivingDiscrepancies,
        returnsRequested,
        incidentsCreated,
        staffGroups,
      };
    });

  const staffNames = new Map<string, string>();
  if (staffNameIds.size > 0) {
    const users = await prisma.user.findMany({
      where: { id: { in: [...staffNameIds] } },
      select: { id: true, fullName: true },
    });
    for (const user of users) staffNames.set(user.id, user.fullName);
  }

  return {
    range: rangeEcho(range),
    generatedAt: new Date().toISOString(),
    rows: rows.map((row) => ({
      warehouseId: row.warehouse.id,
      code: row.warehouse.code,
      name: row.warehouse.name,
      received: row.received,
      transfersDispatched: row.transfersDispatched,
      packagesDispatched: row.packagesDispatched,
      transfersArrived: row.transfersArrived,
      delivered: row.delivered,
      failedAttempts: row.failedAttempts,
      currentInventory: row.currentInventory,
      capacityPackages: row.warehouse.capacityPackages,
      capacityUtilisationPercent:
        row.warehouse.capacityPackages && row.warehouse.capacityPackages > 0
          ? percent(row.currentInventory, row.warehouse.capacityPackages)
          : null,
      aging: row.aging,
      damagedInStock: row.damagedInStock,
      receivingDiscrepancies: row.receivingDiscrepancies,
      returnsRequested: row.returnsRequested,
      incidentsCreated: row.incidentsCreated,
      staffReceiving: row.staffGroups.map((g) => ({
        userId: g.receivedById,
        fullName: staffNames.get(g.receivedById) ?? "Unknown user",
        received: g._count._all,
      })),
    })),
  };
}

// ---------------------------------------------------------------------------
// Driver reports (Part 18.3)
// ---------------------------------------------------------------------------

export interface DriverReportRow {
  driverId: string;
  fullName: string;
  homeWarehouseId: string;
  assigned: number;
  completed: number;
  failed: number;
  attempts: number;
  failedAttempts: number;
  delivered: number;
  lateDeliveries: number;
  onTimePercent: number | null;
  avgDeliveryMinutes: number | null;
  pickupAssigned: number;
  pickupCompleted: number;
  pickupCompletionPercent: number | null;
  codExpectedPaisa: string;
  codCollectedPaisa: string;
  codRemittedVerifiedPaisa: string;
  codOutstandingPaisa: string;
  returnsCreated: number;
  trips: number;
  tripsCompleted: number;
}

export interface DriverReport {
  range: { from: string; to: string; timeZone: string };
  generatedAt: string;
  rows: DriverReportRow[];
}

const VERIFIED_REMITTANCE_WHERE: Prisma.CodRemittanceWhereInput = {
  OR: [
    { status: "VERIFIED" },
    { status: "CLOSED", resolution: "ACCEPTED_COUNTED" },
  ],
};

async function buildDriverRows(
  range: ReportRange,
  drivers: { id: string; userId: string; homeWarehouseId: string }[],
): Promise<DriverReportRow[]> {
  const span = inRange(range);
  const driverIds = drivers.map((d) => d.id);
  if (driverIds.length === 0) return [];

  const users = await prisma.user.findMany({
    where: { id: { in: drivers.map((d) => d.userId) } },
    select: { id: true, fullName: true },
  });
  const nameByUser = new Map(users.map((u) => [u.id, u.fullName]));

  // One grouped SQL pass for delivered / late / average rider time
  // (assignment start → proof of delivery) across all drivers.
  const perfRows = await prisma.$queryRaw<
    {
      driver_id: string;
      delivered: number;
      with_expected: number;
      late: number;
      avg_minutes: number | null;
    }[]
  >`
    SELECT a."driverId" AS driver_id,
           count(*)::int AS delivered,
           count(*) FILTER (WHERE s."expectedDeliveryAt" IS NOT NULL)::int AS with_expected,
           count(*) FILTER (
             WHERE s."expectedDeliveryAt" IS NOT NULL AND pod."deliveredAt" > s."expectedDeliveryAt"
           )::int AS late,
           (AVG(EXTRACT(EPOCH FROM (pod."deliveredAt" - COALESCE(a."startedAt", a."assignedAt")))) / 60.0)::float8 AS avg_minutes
    FROM "app"."ProofOfDelivery" pod
    JOIN "app"."DeliveryAssignment" a ON a."id" = pod."assignmentId"
    JOIN "app"."Package" p ON p."id" = pod."packageId"
    JOIN "app"."Shipment" s ON s."id" = p."shipmentId"
    WHERE pod."supersededById" IS NULL
      AND pod."deliveredAt" >= ${range.fromUtc}
      AND pod."deliveredAt" < ${range.toUtc}
      AND a."driverId" IN (${Prisma.join(driverIds)})
    GROUP BY a."driverId"
  `;
  const perfByDriver = new Map(perfRows.map((r) => [r.driver_id, r]));

  return mapInBatches(drivers, 2, async (driver) => {
      const [
        deliveryGroups,
        pickupGroups,
        attempts,
        failedAttempts,
        codAgg,
        verifiedAgg,
        returnsCreated,
        tripGroups,
      ] = await Promise.all([
        prisma.deliveryAssignment.groupBy({
          by: ["status"],
          where: { driverId: driver.id, kind: "DELIVERY", assignedAt: span },
          _count: { _all: true },
        }),
        prisma.deliveryAssignment.groupBy({
          by: ["status"],
          where: { driverId: driver.id, kind: "PICKUP", assignedAt: span },
          _count: { _all: true },
        }),
        prisma.deliveryAttempt.count({
          where: { assignment: { driverId: driver.id }, attemptedAt: span },
        }),
        prisma.deliveryAttempt.count({
          where: {
            assignment: { driverId: driver.id },
            attemptedAt: span,
            result: { not: "DELIVERED" },
          },
        }),
        prisma.deliveryCodCollection.aggregate({
          where: { collectedById: driver.userId, collectedAt: span },
          _sum: { expectedPaisa: true, collectedPaisa: true },
        }),
        prisma.codRemittanceLine.aggregate({
          where: {
            remittance: VERIFIED_REMITTANCE_WHERE,
            codCollection: { collectedById: driver.userId, collectedAt: span },
          },
          _sum: { verifiedPaisa: true },
        }),
        prisma.returnRequest.count({
          where: {
            createdAt: span,
            package: {
              deliveryAssignments: {
                some: { driverId: driver.id, status: "COMPLETED" },
              },
            },
          },
        }),
        prisma.trip.groupBy({
          by: ["status"],
          where: { driverId: driver.id, createdAt: span },
          _count: { _all: true },
        }),
      ]);
      const sumStatus = (
        groups: { status: string; _count: { _all: number } }[],
        status: string,
      ) => groups.find((g) => g.status === status)?._count._all ?? 0;
      const sumAll = (groups: { _count: { _all: number } }[]) =>
        groups.reduce((sum, g) => sum + g._count._all, 0);

      const assigned = sumAll(deliveryGroups);
      const completed = sumStatus(deliveryGroups, "COMPLETED");
      const failed = sumStatus(deliveryGroups, "FAILED");
      const pickupAssigned = sumAll(pickupGroups);
      const pickupCompleted = sumStatus(pickupGroups, "COMPLETED");
      const perf = perfByDriver.get(driver.id);
      const collected = codAgg._sum.collectedPaisa ?? BigInt(0);
      const verified = verifiedAgg._sum.verifiedPaisa ?? BigInt(0);

      return {
        driverId: driver.id,
        fullName: nameByUser.get(driver.userId) ?? "Unknown driver",
        homeWarehouseId: driver.homeWarehouseId,
        assigned,
        completed,
        failed,
        attempts,
        failedAttempts,
        delivered: perf?.delivered ?? 0,
        lateDeliveries: perf?.late ?? 0,
        onTimePercent: perf
          ? percent(perf.with_expected - perf.late, perf.with_expected)
          : null,
        avgDeliveryMinutes:
          perf?.avg_minutes === null || perf?.avg_minutes === undefined
            ? null
            : Math.round(perf.avg_minutes * 10) / 10,
        pickupAssigned,
        pickupCompleted,
        pickupCompletionPercent: percent(pickupCompleted, pickupAssigned),
        codExpectedPaisa: bigintToString(codAgg._sum.expectedPaisa),
        codCollectedPaisa: collected.toString(),
        codRemittedVerifiedPaisa: verified.toString(),
        codOutstandingPaisa: (collected - verified).toString(),
        returnsCreated,
        trips: sumAll(tripGroups),
        tripsCompleted: sumStatus(tripGroups, "COMPLETED"),
      };
    });
}

export async function getDriverReport(
  actor: ActorContext,
  input: unknown,
): Promise<DriverReport> {
  const filters = parseFilters(input);
  const range = parseRange(filters);
  // Finance-only readers are denied operational reports outright
  // (footnote 32) — before any branch can treat their report.read_all
  // as a pass.
  if (isFinanceOnlyReader(actor) && !hasPermission(actor, "report.read_warehouse")) {
    await requireOperationalReportAll(actor, "Driver");
  }

  let drivers: { id: string; userId: string; homeWarehouseId: string }[];
  if (hasPermission(actor, "report.read_all") && !isFinanceOnlyReader(actor)) {
    drivers = await prisma.driver.findMany({
      where: {
        AND: [
          ...(filters.driverId ? [{ id: filters.driverId }] : []),
          ...(filters.warehouseId ? [{ homeWarehouseId: filters.warehouseId }] : []),
        ],
      },
      select: { id: true, userId: true, homeWarehouseId: true },
      orderBy: { createdAt: "asc" },
    });
  } else if (hasPermission(actor, "report.read_warehouse")) {
    if (filters.warehouseId && !actor.warehouseIds.includes(filters.warehouseId)) {
      await auditAccessDenied(actor, "Driver", {
        warehouseId: filters.warehouseId,
        reason: "warehouse_scope_other_warehouse_report",
      });
      throw new AuthorizationError("Driver reports cover only your own warehouses");
    }
    const homeIds = filters.warehouseId ? [filters.warehouseId] : actor.warehouseIds;
    drivers = await prisma.driver.findMany({
      where: {
        AND: [
          { homeWarehouseId: { in: homeIds } },
          ...(filters.driverId ? [{ id: filters.driverId }] : []),
        ],
      },
      select: { id: true, userId: true, homeWarehouseId: true },
      orderBy: { createdAt: "asc" },
    });
  } else {
    await requirePermAudited(actor, "report.read_all", "Driver");
    drivers = []; // unreachable
  }

  return {
    range: rangeEcho(range),
    generatedAt: new Date().toISOString(),
    rows: await buildDriverRows(range, drivers),
  };
}

/** A driver's own performance report (report.read_self). The driver
 *  id is taken from the actor — a filter naming another driver is an
 *  audited denial. */
export async function getDriverSelfReport(
  actor: ActorContext,
  input: unknown,
): Promise<DriverReport> {
  await requirePermAudited(actor, "report.read_self", "Driver");
  const filters = parseFilters(input);
  const range = parseRange(filters);
  if (!actor.driverId) {
    throw new NotFoundError("No driver profile is linked to your account");
  }
  if (filters.driverId && filters.driverId !== actor.driverId) {
    await auditAccessDenied(actor, "Driver", {
      entityId: filters.driverId,
      reason: "driver_self_report_other_driver",
    });
    throw new AuthorizationError("You can only read your own performance report");
  }
  const driver = await prisma.driver.findUnique({
    where: { id: actor.driverId },
    select: { id: true, userId: true, homeWarehouseId: true },
  });
  if (!driver) throw new NotFoundError("Driver profile not found");
  return {
    range: rangeEcho(range),
    generatedAt: new Date().toISOString(),
    rows: await buildDriverRows(range, [driver]),
  };
}

// ---------------------------------------------------------------------------
// Vendor reports (Part 18.4)
// ---------------------------------------------------------------------------

export interface VendorReportRow {
  vendorId: string;
  businessName: string;
  bookings: number;
  packages: number;
  delivered: number;
  returnsCreated: number;
  returnsCompleted: number;
  deliverySuccessPercent: number | null;
  returnRatePercent: number | null;
  chargesInvoicedPaisa: string;
  invoicesIssued: number;
  outstandingPaisa: string;
  codExpectedPaisa: string;
  codCollectedPaisa: string;
  codSettledPaisa: string;
  settlementsPaid: number;
  settlementsPaidPaisa: string;
  payableBalancePaisa: string;
}

export interface VendorReport {
  range: { from: string; to: string; timeZone: string };
  generatedAt: string;
  rows: VendorReportRow[];
}

export async function getVendorReport(
  actor: ActorContext,
  input: unknown,
): Promise<VendorReport> {
  const filters = parseFilters(input);
  const range = parseRange(filters);
  const span = inRange(range);

  if (actor.vendorId) {
    await requirePermAudited(actor, "report.read_vendor", "Vendor");
  } else {
    await requireOperationalReportAll(actor, "Vendor");
  }
  const vendorId = await resolveVendorScope(actor, filters.vendorId, "Vendor");
  // One PostgreSQL snapshot for every row, including CSV exports. Aggregate
  // independent one-to-many relations before joining so COD, invoice and
  // settlement lines cannot multiply each other. Keep current balances
  // independent of the reporting window. Return money as exact decimal text.
  type Summary = Omit<VendorReportRow, "deliverySuccessPercent" | "returnRatePercent" | "payableBalancePaisa"> &
    { kind: string | null; debit: string; credit: string };
  const data = await prisma.$queryRaw<Summary[]>`
    WITH vendors AS (
      SELECT id AS vendor, "businessName" FROM app."Vendor"
      ${vendorId ? Prisma.sql`WHERE id = ${vendorId}` : Prisma.empty}
    ), orders AS NOT MATERIALIZED (
      SELECT o.id, vendor, o."createdAt" FROM vendors v
      JOIN app."Order" o ON o."vendorId" = v.vendor
    ), bookings AS (
      SELECT vendor, count(*)::int AS bookings FROM orders
      WHERE "createdAt" >= ${span.gte} AND "createdAt" < ${span.lt} GROUP BY vendor
    ), parcels AS NOT MATERIALIZED (
      SELECT vendor, p.id, p."createdAt" FROM orders o JOIN app."Package" p ON p."orderId" = o.id
    ), packages AS (
      SELECT vendor, count(*)::int AS packages FROM parcels
      WHERE "createdAt" >= ${span.gte} AND "createdAt" < ${span.lt} GROUP BY vendor
    ), delivered AS (
      SELECT vendor, count(*)::int AS delivered FROM parcels p
      JOIN app."ProofOfDelivery" d ON d."packageId" = p.id
      WHERE d."supersededById" IS NULL AND d."deliveredAt" >= ${span.gte} AND d."deliveredAt" < ${span.lt}
      GROUP BY vendor
    ), returns AS (
      SELECT vendor,
        count(*) FILTER (WHERE r."createdAt" >= ${span.gte} AND r."createdAt" < ${span.lt})::int AS created,
        count(*) FILTER (WHERE r.status = 'COMPLETED' AND r."completedAt" >= ${span.gte}
          AND r."completedAt" < ${span.lt})::int AS completed
      FROM orders o JOIN app."ReturnRequest" r ON r."orderId" = o.id GROUP BY vendor
    ), cod AS (
      SELECT vendor, sum(c."expectedPaisa") AS expected, sum(c."collectedPaisa") AS collected
      FROM orders o JOIN app."Shipment" s ON s."orderId" = o.id
      JOIN app."DeliveryCodCollection" c ON c."shipmentId" = s.id
      WHERE c."collectedAt" >= ${span.gte} AND c."collectedAt" < ${span.lt} GROUP BY vendor
    ), statements AS (
      SELECT vendor, s.id, s."netPayablePaisa" FROM vendors v
      JOIN app."VendorSettlement" s ON s."vendorId" = v.vendor
      WHERE s.status = 'SETTLED' AND s."settledAt" >= ${span.gte} AND s."settledAt" < ${span.lt}
    ), paid AS (
      SELECT vendor, count(*)::int AS payments, sum("netPayablePaisa") AS net FROM statements GROUP BY vendor
    ), settled AS (
      SELECT vendor, sum(l."amountPaisa") AS settled FROM statements s
      JOIN app."VendorSettlementLine" l ON l."settlementId" = s.id AND l.kind = 'COD_CREDIT' GROUP BY vendor
    ), billed AS (
      SELECT vendor, count(*)::int AS issued, sum(i."totalPaisa") AS invoiced
      FROM vendors v JOIN app."Invoice" i ON i."vendorId" = v.vendor
      WHERE i.status <> 'CANCELLED' AND i."issuedAt" >= ${span.gte} AND i."issuedAt" < ${span.lt} GROUP BY vendor
    ), unpaid AS (
      SELECT vendor, i.id, i."totalPaisa" FROM vendors v JOIN app."Invoice" i ON i."vendorId" = v.vendor
      WHERE i.status IN ('ISSUED', 'PARTIALLY_PAID')
    ), credits AS (
      -- Same components as invoicePaidComponentsBatch, net of refunds.
      SELECT i.id, a."amountPaisa" - a."refundedPaisa" AS amount FROM unpaid i
        JOIN app."PaymentAllocation" a ON a."invoiceId" = i.id
      UNION ALL
      SELECT i.id, l."amountPaisa" FROM unpaid i JOIN app."VendorSettlementLine" l ON l."invoiceId" = i.id
        JOIN app."VendorSettlement" s ON s.id = l."settlementId"
        WHERE l.kind = 'SHIPPING_CHARGE' AND s.status = 'SETTLED'
      UNION ALL
      SELECT i.id, a."amountPaisa" FROM unpaid i JOIN app."FinancialAdjustment" a ON a."targetId" = i.id
        WHERE a."targetType" = 'INVOICE' AND a.status = 'APPLIED'
    ), outstanding AS (
      SELECT vendor, sum(greatest(i."totalPaisa" - coalesce(c.amount, 0), 0)) AS due
      FROM unpaid i LEFT JOIN (SELECT id, sum(amount) AS amount FROM credits GROUP BY id) c USING (id)
      GROUP BY vendor
    ), ledger AS (
      SELECT vendor, a.kind, sum(t."amountPaisa") FILTER (WHERE t.direction = 'DEBIT') AS debit,
        sum(t."amountPaisa") FILTER (WHERE t.direction = 'CREDIT') AS credit
      FROM vendors v JOIN app."FinancialAccount" a ON a.code = 'VENDOR_PAYABLE:' || v.vendor
      JOIN app."LedgerTransaction" t ON t."accountId" = a.id GROUP BY vendor, a.kind
    )
    SELECT vendor AS "vendorId", "businessName", coalesce(b.bookings,0) AS bookings,
      coalesce(p.packages,0) AS packages, coalesce(d.delivered,0) AS delivered,
      coalesce(r.created,0) AS "returnsCreated", coalesce(r.completed,0) AS "returnsCompleted",
      coalesce(i.invoiced,0)::text AS "chargesInvoicedPaisa", coalesce(i.issued,0) AS "invoicesIssued",
      coalesce(o.due,0)::text AS "outstandingPaisa", coalesce(c.expected,0)::text AS "codExpectedPaisa",
      coalesce(c.collected,0)::text AS "codCollectedPaisa", coalesce(s.settled,0)::text AS "codSettledPaisa",
      coalesce(t.payments,0) AS "settlementsPaid", coalesce(t.net,0)::text AS "settlementsPaidPaisa",
      l.kind, coalesce(l.debit,0)::text AS debit, coalesce(l.credit,0)::text AS credit
    FROM vendors LEFT JOIN bookings b USING (vendor) LEFT JOIN packages p USING (vendor)
    LEFT JOIN delivered d USING (vendor) LEFT JOIN returns r USING (vendor) LEFT JOIN cod c USING (vendor)
    LEFT JOIN paid t USING (vendor) LEFT JOIN settled s USING (vendor) LEFT JOIN billed i USING (vendor)
    LEFT JOIN outstanding o USING (vendor) LEFT JOIN ledger l USING (vendor)
    ORDER BY "businessName", vendor
  `;
  const rows = data.map(({ kind, debit, credit, ...row }) => ({
    ...row,
    deliverySuccessPercent: percent(row.delivered, row.delivered + row.returnsCompleted),
    returnRatePercent: percent(row.returnsCreated, row.bookings),
    payableBalancePaisa: balanceFromSums(kind ?? "", { DEBIT: BigInt(debit), CREDIT: BigInt(credit) }).toString(),
  }));

  return { range: rangeEcho(range), generatedAt: new Date().toISOString(), rows };
}

// ---------------------------------------------------------------------------
// Transfer / line-haul summary (Part 18.1 transfer performance)
// ---------------------------------------------------------------------------

export interface TransferReportRow {
  originWarehouseId: string;
  originCode: string;
  destinationWarehouseId: string;
  destinationCode: string;
  transfers: number;
  byStatus: { status: string; count: number }[];
  items: number;
  itemsReceived: number;
  itemsDiscrepant: number;
  avgTransitMinutes: number | null;
}

export interface TransferReport {
  range: { from: string; to: string; timeZone: string };
  generatedAt: string;
  rows: TransferReportRow[];
}

export async function getTransferReport(
  actor: ActorContext,
  input: unknown,
): Promise<TransferReport> {
  const filters = parseFilters(input);
  const range = parseRange(filters);
  const scopeIds = await resolveWarehouseScope(actor, filters.warehouseId, "Transfer");

  const conditions: Prisma.Sql[] = [
    Prisma.sql`t."createdAt" >= ${range.fromUtc}`,
    Prisma.sql`t."createdAt" < ${range.toUtc}`,
  ];
  if (scopeIds) {
    // Scope predicate: the transfer touches one of the actor's
    // warehouses on either leg — composed inside the query under AND
    // with the range (never a post-filter). A membership-less scoped
    // actor matches nothing: Prisma.join throws on an empty list, so
    // the empty scope is a FALSE condition instead — the same empty
    // report the other scoped reports return (Phase 9 review P9-R5).
    conditions.push(
      scopeIds.length === 0
        ? Prisma.sql`FALSE`
        : Prisma.sql`(t."originWarehouseId" IN (${Prisma.join(scopeIds)}) OR t."destinationWarehouseId" IN (${Prisma.join(scopeIds)}))`,
    );
  }
  const rows = await prisma.$queryRaw<TransferReportRow[]>`
    WITH scoped AS (
      SELECT t.id, t."originWarehouseId" AS origin, t."destinationWarehouseId" AS destination,
             t.status, t."arrivedAt" - t."dispatchedAt" AS transit
      FROM "app"."Transfer" t WHERE ${Prisma.join(conditions, " AND ")}
    ), routes AS (
      SELECT origin, destination, count(*)::int AS transfers,
             round(avg(extract(epoch FROM transit)) / 60, 1)::float8 AS minutes
      FROM scoped GROUP BY origin, destination
    ), statuses AS (
      SELECT origin, destination, jsonb_agg(jsonb_build_object('status', status, 'count', n)
                                             ORDER BY status) AS counts
      FROM (SELECT origin, destination, status, count(*) AS n
            FROM scoped GROUP BY origin, destination, status) grouped
      GROUP BY origin, destination
    ), items AS (
      SELECT origin, destination, count(*)::int AS total,
             count(*) FILTER (WHERE ti."itemStatus" = 'RECEIVED')::int AS received,
             count(*) FILTER (WHERE ti."itemStatus" IN ('MISSING', 'DAMAGED'))::int AS discrepant
      FROM scoped t JOIN "app"."TransferItem" ti ON ti."transferId" = t.id
      GROUP BY origin, destination
    )
    SELECT r.origin AS "originWarehouseId", wh_from.code AS "originCode",
           r.destination AS "destinationWarehouseId", wh_to.code AS "destinationCode",
           r.transfers, s.counts AS "byStatus", coalesce(i.total, 0) AS items,
           coalesce(i.received, 0) AS "itemsReceived", coalesce(i.discrepant, 0) AS "itemsDiscrepant",
           r.minutes AS "avgTransitMinutes"
    FROM routes r
    JOIN statuses s USING (origin, destination)
    LEFT JOIN items i USING (origin, destination)
    JOIN "app"."Warehouse" wh_from ON wh_from.id = r.origin
    JOIN "app"."Warehouse" wh_to ON wh_to.id = r.destination
    ORDER BY r.origin, r.destination
  `;
  return { range: rangeEcho(range), generatedAt: new Date().toISOString(), rows };
}
