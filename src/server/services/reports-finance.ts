import "server-only";

import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db/prisma";
import { AuthorizationError, type ActorContext } from "@/lib/auth/actor";
import { DomainValidationError } from "@/lib/errors";
import { bigintToString, resolveReportRange, type ReportRange } from "@/lib/reports/domain";
import { forEachOpenInvoiceBatch } from "@/server/services/finance-overview";
import { invoicePaidComponentsBatch } from "@/server/services/invoices";
import {
  auditAccessDenied,
  parse,
  requirePermAudited,
} from "@/server/services/scoping";
import { reportFiltersSchema, type ReportFilters } from "@/server/services/reports";

/**
 * Financial reporting (Phase 9): the finance report (api-reference
 * §16, permission finance.read) and the detailed COD report.
 *
 * Every figure derives from the Phase 7 records — invoices and their
 * paid components (the same invoicePaidComponentsBatch derivation the
 * finance dashboard uses), payments, remittances and their lines,
 * settlements, refunds, adjustments and the ledger itself. COD is a
 * liability until settled, never revenue (rule F0): it appears here
 * as expected / collected / remitted / outstanding, reconciling to
 * the paisa by construction:
 *
 *   expected − collected            = Σ (expected − collected) per collection
 *   collected − verifiedRemitted    = outstanding with riders
 *   outstanding                     = awaitingRemittance + inOpenRemittance
 *
 * COD scoping mirrors the Phase 7 F2 law (cod-remittances.ts):
 * FINANCE / ADMIN / SUPER_ADMIN read company-wide; a vendor reads
 * only collections on their own shipments; a rider reads only their
 * own collections; a warehouse-scoped reader reads only collections
 * delivered from their warehouses (batch attribution) and riders
 * homed there.
 */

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
// Finance report (GET /api/reports/finance)
// ---------------------------------------------------------------------------

export interface FinanceReport {
  range: { from: string; to: string; timeZone: string };
  generatedAt: string;
  invoiced: {
    count: number;
    totalPaisa: string;
    byStatus: { status: string; count: number; totalPaisa: string }[];
  };
  paymentsReceived: {
    count: number;
    totalPaisa: string;
    byMethod: { method: string; count: number; totalPaisa: string }[];
  };
  ledgerShippingRevenuePaisa: string;
  outstanding: {
    openInvoices: number;
    outstandingPaisa: string;
    ageing: {
      notDuePaisa: string;
      overdue1to30Paisa: string;
      overdue31to60Paisa: string;
      overdue61to90Paisa: string;
      overdueOver90Paisa: string;
    };
  };
  settlements: {
    byStatus: { status: string; count: number; netPayablePaisa: string }[];
    paidOut: { count: number; netPayablePaisa: string };
  };
  refunds: { processedCount: number; processedPaisa: string; requestedOpen: number };
  adjustments: { appliedCount: number; appliedPaisa: string; requestedOpen: number };
  codReconciliation: {
    expectedPaisa: string;
    collectedPaisa: string;
    mismatchCollections: number;
    remittancesByStatus: {
      status: string;
      count: number;
      declaredPaisa: string;
      countedPaisa: string;
    }[];
    openDiscrepancies: { count: number; discrepancyPaisa: string };
  };
}

export async function getFinanceReport(
  actor: ActorContext,
  input: unknown,
): Promise<FinanceReport> {
  await requirePermAudited(actor, "finance.read", "Report");
  const filters = parseFilters(input);
  const range = parseRange(filters);
  const span = inRange(range);
  const vendorScope = filters.vendorId ? { vendorId: filters.vendorId } : {};

  // Vendor filter completeness (Phase 9 review P9-R3): the sections
  // below that carry no vendor column of their own scope through the
  // joins that DO attribute them to a vendor —
  //  - remittances and their open discrepancies: remittances
  //    CONTAINING the vendor's collections (lines → collection →
  //    shipment → order);
  //  - adjustments: via their polymorphic target — the invoice's
  //    vendor, the collection's shipment vendor, the payment's
  //    payer, the settlement's vendor. LEDGER targets belong to no
  //    vendor and drop out of a vendor-filtered report.
  const remittanceVendorScope: Prisma.CodRemittanceWhereInput | null =
    filters.vendorId
      ? {
          lines: {
            some: {
              codCollection: {
                shipment: { order: { vendorId: filters.vendorId } },
              },
            },
          },
        }
      : null;
  // Adjustment figures (performance audit C4): the vendor scope is
  // an EXISTS predicate per polymorphic target type inside ONE SQL
  // aggregate, instead of loading every invoice / collection /
  // payment / settlement id for the vendor into memory and feeding
  // four giant IN lists back to Prisma. LEDGER targets match no
  // branch and drop out, exactly as before.
  const adjustmentsPromise = (async (): Promise<{
    appliedCount: number;
    appliedPaisa: bigint;
    requestedOpen: number;
  }> => {
    if (!filters.vendorId) {
      const [applied, requestedOpen] = await Promise.all([
        prisma.financialAdjustment.aggregate({
          where: { status: "APPLIED", appliedAt: span },
          _sum: { amountPaisa: true },
          _count: { _all: true },
        }),
        prisma.financialAdjustment.count({ where: { status: "REQUESTED" } }),
      ]);
      return {
        appliedCount: applied._count._all,
        appliedPaisa: applied._sum.amountPaisa ?? BigInt(0),
        requestedOpen,
      };
    }
    const vendorId = filters.vendorId;
    const rows = await prisma.$queryRaw<
      { applied_count: number; applied_paisa: bigint; requested_count: number }[]
    >`
      SELECT
        count(*) FILTER (
          WHERE fa."status" = 'APPLIED'
            AND fa."appliedAt" >= ${span.gte} AND fa."appliedAt" < ${span.lt}
        )::int AS applied_count,
        COALESCE(SUM(fa."amountPaisa") FILTER (
          WHERE fa."status" = 'APPLIED'
            AND fa."appliedAt" >= ${span.gte} AND fa."appliedAt" < ${span.lt}
        ), 0)::bigint AS applied_paisa,
        count(*) FILTER (WHERE fa."status" = 'REQUESTED')::int AS requested_count
      FROM "app"."FinancialAdjustment" fa
      WHERE
        (fa."targetType" = 'INVOICE' AND EXISTS (
          SELECT 1 FROM "app"."Invoice" i
          WHERE i."id" = fa."targetId" AND i."vendorId" = ${vendorId}))
        OR (fa."targetType" = 'COD_COLLECTION' AND EXISTS (
          SELECT 1 FROM "app"."DeliveryCodCollection" c
          JOIN "app"."Shipment" s ON s."id" = c."shipmentId"
          JOIN "app"."Order" o ON o."id" = s."orderId"
          WHERE c."id" = fa."targetId" AND o."vendorId" = ${vendorId}))
        OR (fa."targetType" = 'PAYMENT' AND EXISTS (
          SELECT 1 FROM "app"."Payment" pay
          WHERE pay."id" = fa."targetId" AND pay."payerVendorId" = ${vendorId}))
        OR (fa."targetType" = 'SETTLEMENT' AND EXISTS (
          SELECT 1 FROM "app"."VendorSettlement" vs
          WHERE vs."id" = fa."targetId" AND vs."vendorId" = ${vendorId}))
    `;
    const row = rows[0];
    return {
      appliedCount: row?.applied_count ?? 0,
      appliedPaisa: row?.applied_paisa ?? BigInt(0),
      requestedOpen: row?.requested_count ?? 0,
    };
  })();

  const [
    invoicedGroups,
    paymentGroups,
    refundsAgg,
    refundsRequested,
    adjustments,
    settlementGroups,
    settlementsPaidAgg,
    codAgg,
    codMismatch,
    remittanceGroups,
    discrepancyAgg,
  ] = await Promise.all([
    prisma.invoice.groupBy({
      by: ["status"],
      where: { issuedAt: span, ...vendorScope },
      _sum: { totalPaisa: true },
      _count: { _all: true },
      orderBy: { status: "asc" },
    }),
    prisma.payment.groupBy({
      by: ["method"],
      where: {
        AND: [
          { createdAt: span },
          { status: "PAID" },
          ...(filters.vendorId ? [{ payerVendorId: filters.vendorId }] : []),
        ],
      },
      _sum: { amountPaisa: true },
      _count: { _all: true },
      orderBy: { method: "asc" },
    }),
    prisma.refund.aggregate({
      where: {
        AND: [
          { status: "PROCESSED" },
          { processedAt: span },
          ...(filters.vendorId
            ? [{ payment: { payerVendorId: filters.vendorId } }]
            : []),
        ],
      },
      _sum: { amountPaisa: true },
      _count: { _all: true },
    }),
    prisma.refund.count({
      where: {
        AND: [
          { status: "REQUESTED" },
          ...(filters.vendorId
            ? [{ payment: { payerVendorId: filters.vendorId } }]
            : []),
        ],
      },
    }),
    adjustmentsPromise,
    prisma.vendorSettlement.groupBy({
      by: ["status"],
      where: { createdAt: span, ...vendorScope },
      _sum: { netPayablePaisa: true },
      _count: { _all: true },
      orderBy: { status: "asc" },
    }),
    prisma.vendorSettlement.aggregate({
      where: { status: "SETTLED", settledAt: span, ...vendorScope },
      _sum: { netPayablePaisa: true },
      _count: { _all: true },
    }),
    prisma.deliveryCodCollection.aggregate({
      where: {
        AND: [
          { collectedAt: span },
          ...(filters.vendorId
            ? [{ shipment: { order: { vendorId: filters.vendorId } } }]
            : []),
        ],
      },
      _sum: { expectedPaisa: true, collectedPaisa: true },
    }),
    prisma.deliveryCodCollection.count({
      where: {
        AND: [
          { collectedAt: span },
          { status: "MISMATCH" },
          ...(filters.vendorId
            ? [{ shipment: { order: { vendorId: filters.vendorId } } }]
            : []),
        ],
      },
    }),
    prisma.codRemittance.groupBy({
      by: ["status"],
      where: {
        AND: [
          { submittedAt: span },
          ...(remittanceVendorScope ? [remittanceVendorScope] : []),
        ],
      },
      _sum: { declaredAmountPaisa: true, countedAmountPaisa: true },
      _count: { _all: true },
      orderBy: { status: "asc" },
    }),
    // Open discrepancies: count + Σ|discrepancyPaisa| in SQL
    // (performance audit C4) instead of loading every discrepancy
    // remittance; the vendor scope is the same lines→collection→
    // shipment→order EXISTS as remittanceVendorScope above.
    prisma.$queryRaw<{ n: number; total: bigint }[]>`
      SELECT count(*)::int AS n,
             COALESCE(SUM(ABS(COALESCE(r."discrepancyPaisa", 0))), 0)::bigint AS total
      FROM "app"."CodRemittance" r
      WHERE r."status" = 'DISCREPANCY'
      ${filters.vendorId ? Prisma.sql`AND EXISTS (
        SELECT 1 FROM "app"."CodRemittanceLine" l
        JOIN "app"."DeliveryCodCollection" c ON c."id" = l."codCollectionId"
        JOIN "app"."Shipment" s ON s."id" = c."shipmentId"
        JOIN "app"."Order" o ON o."id" = s."orderId"
        WHERE l."remittanceId" = r."id" AND o."vendorId" = ${filters.vendorId})` : Prisma.empty}
    `,
  ]);

  // Ledger shipping revenue for the period: credits − debits on the
  // SHIPPING_REVENUE account, straight from the append-only ledger.
  const revenueAccount = await prisma.financialAccount.findUnique({
    where: { code: "SHIPPING_REVENUE" },
    select: { id: true },
  });
  let ledgerRevenue = BigInt(0);
  if (revenueAccount) {
    const ledgerGroups = await prisma.ledgerTransaction.groupBy({
      by: ["direction"],
      where: { accountId: revenueAccount.id, createdAt: span },
      _sum: { amountPaisa: true },
    });
    for (const group of ledgerGroups) {
      const amount = group._sum.amountPaisa ?? BigInt(0);
      ledgerRevenue += group.direction === "CREDIT" ? amount : -amount;
    }
  }

  // Outstanding + ageing (snapshot): outstanding per invoice is the
  // Phase 7 derivation; the bucket is set by its due date against now.
  const now = new Date();
  const DAY = 24 * 60 * 60 * 1000;
  let outstandingTotal = BigInt(0);
  const ageing = {
    notDue: BigInt(0),
    d1to30: BigInt(0),
    d31to60: BigInt(0),
    d61to90: BigInt(0),
    over90: BigInt(0),
  };
  const openInvoiceCount = await forEachOpenInvoiceBatch(
    { status: { in: ["ISSUED", "PARTIALLY_PAID"] }, ...vendorScope },
    async (batch) => {
      const paidByInvoice = await invoicePaidComponentsBatch(
        prisma,
        batch.map((invoice) => invoice.id),
      );
      for (const invoice of batch) {
        const paid = paidByInvoice.get(invoice.id);
        const due = invoice.totalPaisa - (paid?.totalPaidPaisa ?? BigInt(0));
        if (due <= BigInt(0)) continue;
        outstandingTotal += due;
        if (!invoice.dueAt || invoice.dueAt >= now) ageing.notDue += due;
        else {
          const days = Math.floor((now.getTime() - invoice.dueAt.getTime()) / DAY);
          if (days <= 30) ageing.d1to30 += due;
          else if (days <= 60) ageing.d31to60 += due;
          else if (days <= 90) ageing.d61to90 += due;
          else ageing.over90 += due;
        }
      }
    },
  );

  const openDiscrepancyTotal = discrepancyAgg[0]?.total ?? BigInt(0);

  // Headline invoiced figures mirror the overview definition
  // exactly: CANCELLED (voided) invoices are not invoiced revenue
  // (Phase 9 review P9-R2). The byStatus breakdown in the response
  // keeps every status group, CANCELLED included.
  const invoicedBillable = invoicedGroups.filter((g) => g.status !== "CANCELLED");
  const invoicedTotal = invoicedBillable.reduce(
    (sum, g) => sum + (g._sum.totalPaisa ?? BigInt(0)),
    BigInt(0),
  );
  const invoicedCount = invoicedBillable.reduce((sum, g) => sum + g._count._all, 0);
  const paymentsTotal = paymentGroups.reduce(
    (sum, g) => sum + (g._sum.amountPaisa ?? BigInt(0)),
    BigInt(0),
  );
  const paymentsCount = paymentGroups.reduce((sum, g) => sum + g._count._all, 0);

  return {
    range: rangeEcho(range),
    generatedAt: new Date().toISOString(),
    invoiced: {
      count: invoicedCount,
      totalPaisa: invoicedTotal.toString(),
      byStatus: invoicedGroups.map((g) => ({
        status: g.status,
        count: g._count._all,
        totalPaisa: bigintToString(g._sum.totalPaisa),
      })),
    },
    paymentsReceived: {
      count: paymentsCount,
      totalPaisa: paymentsTotal.toString(),
      byMethod: paymentGroups.map((g) => ({
        method: g.method,
        count: g._count._all,
        totalPaisa: bigintToString(g._sum.amountPaisa),
      })),
    },
    ledgerShippingRevenuePaisa: ledgerRevenue.toString(),
    outstanding: {
      openInvoices: openInvoiceCount,
      outstandingPaisa: outstandingTotal.toString(),
      ageing: {
        notDuePaisa: ageing.notDue.toString(),
        overdue1to30Paisa: ageing.d1to30.toString(),
        overdue31to60Paisa: ageing.d31to60.toString(),
        overdue61to90Paisa: ageing.d61to90.toString(),
        overdueOver90Paisa: ageing.over90.toString(),
      },
    },
    settlements: {
      byStatus: settlementGroups.map((g) => ({
        status: g.status,
        count: g._count._all,
        netPayablePaisa: bigintToString(g._sum.netPayablePaisa),
      })),
      paidOut: {
        count: settlementsPaidAgg._count._all,
        netPayablePaisa: bigintToString(settlementsPaidAgg._sum.netPayablePaisa),
      },
    },
    refunds: {
      processedCount: refundsAgg._count._all,
      processedPaisa: bigintToString(refundsAgg._sum.amountPaisa),
      requestedOpen: refundsRequested,
    },
    adjustments: {
      appliedCount: adjustments.appliedCount,
      appliedPaisa: adjustments.appliedPaisa.toString(),
      requestedOpen: adjustments.requestedOpen,
    },
    codReconciliation: {
      expectedPaisa: bigintToString(codAgg._sum.expectedPaisa),
      collectedPaisa: bigintToString(codAgg._sum.collectedPaisa),
      mismatchCollections: codMismatch,
      remittancesByStatus: remittanceGroups.map((g) => ({
        status: g.status,
        count: g._count._all,
        declaredPaisa: bigintToString(g._sum.declaredAmountPaisa),
        countedPaisa: bigintToString(g._sum.countedAmountPaisa),
      })),
      openDiscrepancies: {
        count: discrepancyAgg[0]?.n ?? 0,
        discrepancyPaisa: openDiscrepancyTotal.toString(),
      },
    },
  };
}

// ---------------------------------------------------------------------------
// COD report (detailed — per rider and per warehouse)
// ---------------------------------------------------------------------------

export interface CodReportRow {
  key: string;
  label: string;
  collections: number;
  expectedPaisa: string;
  collectedPaisa: string;
  differencePaisa: string;
  mismatchCollections: number;
  remittedVerifiedPaisa: string;
  awaitingRemittancePaisa: string;
  inOpenRemittancePaisa: string;
  outstandingPaisa: string;
}

export interface CodReport {
  range: { from: string; to: string; timeZone: string };
  generatedAt: string;
  totals: CodReportRow;
  riders: CodReportRow[];
  warehouses: CodReportRow[];
}

const GLOBAL_COD_ROLES: readonly string[] = ["FINANCE", "ADMIN", "SUPER_ADMIN"];

interface CodAccumulator {
  collections: number;
  expected: bigint;
  collected: bigint;
  difference: bigint;
  mismatches: number;
  verified: bigint;
  awaiting: bigint;
  inOpen: bigint;
}

function newAccumulator(): CodAccumulator {
  return {
    collections: 0,
    expected: BigInt(0),
    collected: BigInt(0),
    difference: BigInt(0),
    mismatches: 0,
    verified: BigInt(0),
    awaiting: BigInt(0),
    inOpen: BigInt(0),
  };
}

function toRow(key: string, label: string, acc: CodAccumulator): CodReportRow {
  return {
    key,
    label,
    collections: acc.collections,
    expectedPaisa: acc.expected.toString(),
    collectedPaisa: acc.collected.toString(),
    differencePaisa: acc.difference.toString(),
    mismatchCollections: acc.mismatches,
    remittedVerifiedPaisa: acc.verified.toString(),
    awaitingRemittancePaisa: acc.awaiting.toString(),
    inOpenRemittancePaisa: acc.inOpen.toString(),
    outstandingPaisa: (acc.collected - acc.verified).toString(),
  };
}

export async function getCodReport(
  actor: ActorContext,
  input: unknown,
): Promise<CodReport> {
  await requirePermAudited(actor, "cod.read", "DeliveryCodCollection");
  const filters = parseFilters(input);
  const range = parseRange(filters);
  const span = inRange(range);

  const isGlobal = actor.roles.some((role) => GLOBAL_COD_ROLES.includes(role));

  // Scope resolution is unchanged (F2 law, audited denials above the
  // queries); only the aggregation moved to SQL (performance audit
  // C4) — three grouped queries (total / rider / warehouse) instead
  // of loading every collection in range into memory.
  let vendorScopeId: string | null = null;
  if (actor.vendorId) {
    // Vendor scope (F2): collections on their own shipments only.
    if (filters.vendorId && filters.vendorId !== actor.vendorId) {
      await auditAccessDenied(actor, "DeliveryCodCollection", {
        entityId: filters.vendorId,
        reason: "vendor_scope_other_vendor_cod_report",
      });
      throw new AuthorizationError("Vendors can only read their own COD report");
    }
    vendorScopeId = actor.vendorId;
  } else if (filters.vendorId) {
    vendorScopeId = filters.vendorId;
  }

  let driverScopeId: string | null = null;
  if (actor.driverId) {
    // Rider scope: own collections only.
    if (filters.driverId && filters.driverId !== actor.driverId) {
      await auditAccessDenied(actor, "DeliveryCodCollection", {
        entityId: filters.driverId,
        reason: "rider_scope_other_driver_cod_report",
      });
      throw new AuthorizationError("Riders can only read their own COD report");
    }
    driverScopeId = actor.driverId;
  } else if (filters.driverId) {
    driverScopeId = filters.driverId;
  }

  let warehouseScope: string[] | null = null;
  if (!isGlobal && !actor.vendorId && !actor.driverId) {
    // Warehouse-scoped reader: collections delivered from their own
    // warehouses (batch attribution), per the F2 warehouse law.
    if (filters.warehouseId && !actor.warehouseIds.includes(filters.warehouseId)) {
      await auditAccessDenied(actor, "DeliveryCodCollection", {
        warehouseId: filters.warehouseId,
        reason: "warehouse_scope_other_warehouse_cod_report",
      });
      throw new AuthorizationError("COD reports cover only your own warehouses");
    }
    warehouseScope = filters.warehouseId ? [filters.warehouseId] : [...actor.warehouseIds];
  }

  const conditions: Prisma.Sql[] = [
    Prisma.sql`c."collectedAt" >= ${span.gte}`,
    Prisma.sql`c."collectedAt" < ${span.lt}`,
  ];
  if (vendorScopeId) conditions.push(Prisma.sql`o."vendorId" = ${vendorScopeId}`);
  if (driverScopeId) conditions.push(Prisma.sql`a."driverId" = ${driverScopeId}`);
  if (warehouseScope) {
    // Empty membership scope matches nothing (Prisma `in: []`
    // semantics) — Prisma.join would throw on an empty list.
    conditions.push(
      warehouseScope.length === 0
        ? Prisma.sql`FALSE`
        : Prisma.sql`b."warehouseId" IN (${Prisma.join(warehouseScope)})`,
    );
  } else if (filters.warehouseId) {
    conditions.push(Prisma.sql`b."warehouseId" = ${filters.warehouseId}`);
  }

  // Per-collection derivations, mirroring the previous in-memory
  // accumulation exactly. CodRemittanceLine.codCollectionId is
  // unique, so the LEFT JOINs cannot fan out:
  //  - verified: the line's verifiedPaisa when its remittance is
  //    VERIFIED or CLOSED/ACCEPTED_COUNTED, else 0;
  //  - awaiting: collected when there is no line, or the line's
  //    remittance CLOSED without acceptance;
  //  - inOpen: the unverified tail of a verified line (when
  //    positive), or the line's collectedPaisa while its remittance
  //    is still open (not CLOSED and not verified).
  const isVerified = Prisma.sql`(
    r."status" = 'VERIFIED'
    OR (r."status" = 'CLOSED' AND r."resolution" = 'ACCEPTED_COUNTED'))`;
  const aggregates = Prisma.sql`
    count(*)::int AS collections,
    COALESCE(SUM(c."expectedPaisa"), 0)::bigint AS expected,
    COALESCE(SUM(c."collectedPaisa"), 0)::bigint AS collected,
    COALESCE(SUM(c."expectedPaisa" - c."collectedPaisa"), 0)::bigint AS difference,
    count(*) FILTER (WHERE c."status" = 'MISMATCH')::int AS mismatches,
    COALESCE(SUM(CASE WHEN ${isVerified}
      THEN COALESCE(l."verifiedPaisa", 0) ELSE 0 END), 0)::bigint AS verified,
    COALESCE(SUM(CASE
      WHEN l."id" IS NULL THEN c."collectedPaisa"
      WHEN ${isVerified} THEN 0
      WHEN r."status" <> 'CLOSED' THEN 0
      ELSE c."collectedPaisa" END), 0)::bigint AS awaiting,
    COALESCE(SUM(CASE
      WHEN l."id" IS NULL THEN 0
      WHEN ${isVerified}
        THEN GREATEST(c."collectedPaisa" - COALESCE(l."verifiedPaisa", 0), 0)
      WHEN r."status" <> 'CLOSED' THEN l."collectedPaisa"
      ELSE 0 END), 0)::bigint AS in_open`;
  const fromJoins = Prisma.sql`
    FROM "app"."DeliveryCodCollection" c
    JOIN "app"."DeliveryAssignment" a ON a."id" = c."assignmentId"
    JOIN "app"."Shipment" s ON s."id" = c."shipmentId"
    JOIN "app"."Order" o ON o."id" = s."orderId"
    LEFT JOIN "app"."DeliveryBatch" b ON b."id" = c."batchId"
    LEFT JOIN "app"."CodRemittanceLine" l ON l."codCollectionId" = c."id"
    LEFT JOIN "app"."CodRemittance" r ON r."id" = l."remittanceId"
    WHERE ${Prisma.join(conditions, " AND ")}`;

  interface CodAggregateRow {
    collections: number;
    expected: bigint;
    collected: bigint;
    difference: bigint;
    mismatches: number;
    verified: bigint;
    awaiting: bigint;
    in_open: bigint;
  }
  const toAccumulator = (row: CodAggregateRow | undefined): CodAccumulator =>
    row
      ? {
          collections: row.collections,
          expected: row.expected,
          collected: row.collected,
          difference: row.difference,
          mismatches: row.mismatches,
          verified: row.verified,
          awaiting: row.awaiting,
          inOpen: row.in_open,
        }
      : newAccumulator();

  const [totalRows, riderRowsRaw, warehouseRowsRaw] = await Promise.all([
    prisma.$queryRaw<CodAggregateRow[]>`SELECT ${aggregates} ${fromJoins}`,
    prisma.$queryRaw<(CodAggregateRow & { key: string })[]>`
      SELECT a."driverId" AS key, ${aggregates} ${fromJoins}
      GROUP BY a."driverId"`,
    // Warehouse attribution: batch warehouse, falling back to the
    // shipment destination; collections with neither are omitted
    // from the per-warehouse rows (but stay in totals/riders).
    prisma.$queryRaw<(CodAggregateRow & { key: string })[]>`
      SELECT COALESCE(b."warehouseId", s."destinationWarehouseId") AS key,
             ${aggregates} ${fromJoins}
      GROUP BY COALESCE(b."warehouseId", s."destinationWarehouseId")
      HAVING COALESCE(b."warehouseId", s."destinationWarehouseId") IS NOT NULL`,
  ]);

  const totals = toAccumulator(totalRows[0]);
  const byRider = new Map<string, CodAccumulator>(
    riderRowsRaw.map((row) => [row.key, toAccumulator(row)]),
  );
  const byWarehouse = new Map<string, CodAccumulator>(
    warehouseRowsRaw.map((row) => [row.key, toAccumulator(row)]),
  );

  // Labels: rider names via their driver profiles, warehouse codes.
  const riderIds = [...byRider.keys()];
  const drivers = riderIds.length
    ? await prisma.driver.findMany({
        where: { id: { in: riderIds } },
        select: { id: true, user: { select: { fullName: true } } },
      })
    : [];
  const driverNames = new Map(drivers.map((d) => [d.id, d.user.fullName]));
  const warehouseIds = [...byWarehouse.keys()];
  const warehouses = warehouseIds.length
    ? await prisma.warehouse.findMany({
        where: { id: { in: warehouseIds } },
        select: { id: true, code: true, name: true },
      })
    : [];
  const warehouseLabels = new Map(
    warehouses.map((w) => [w.id, `${w.code} — ${w.name}`]),
  );

  // A warehouse-scoped reader's per-rider rows cover only riders
  // homed at their warehouses (F2) — the rows are selected from the
  // scoped cohort AND the rider home scope, both server-side.
  let riderRows = [...byRider.entries()];
  if (warehouseScope) {
    const homed = await prisma.driver.findMany({
      where: { id: { in: riderIds }, homeWarehouseId: { in: warehouseScope } },
      select: { id: true },
    });
    const homedIds = new Set(homed.map((d) => d.id));
    riderRows = riderRows.filter(([driverId]) => homedIds.has(driverId));
  }

  return {
    range: rangeEcho(range),
    generatedAt: new Date().toISOString(),
    totals: toRow("total", "All collections in scope", totals),
    riders: riderRows
      .map(([driverId, acc]) =>
        toRow(driverId, driverNames.get(driverId) ?? "Unknown rider", acc),
      )
      .sort((a, b) => a.label.localeCompare(b.label)),
    warehouses: [...byWarehouse.entries()]
      .map(([warehouseId, acc]) =>
        toRow(warehouseId, warehouseLabels.get(warehouseId) ?? warehouseId, acc),
      )
      .sort((a, b) => a.label.localeCompare(b.label)),
  };
}
