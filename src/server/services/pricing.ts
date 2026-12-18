import "server-only";

import { z } from "zod";
import { AuthorizationError } from "@/lib/auth/actor";
import { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db/prisma";
import { DomainValidationError, NotFoundError } from "@/lib/errors";
import type { ActorContext } from "@/lib/auth/actor";
import { requirePermAudited } from "@/server/services/scoping";
import {
  billableWeightKg,
  shippingChargePaisa,
  volumetricWeightKg,
} from "@/lib/bookings/pricing-math";

type Tx = Prisma.TransactionClient;

/**
 * Pricing resolution (docs/business-requirements.md §6.3): rates are
 * configuration rows, never code. Resolution picks the most specific
 * active, in-date rule for (service, origin area, destination area,
 * billable weight); the winning rule and the computed charge are
 * snapshotted onto the Shipment at booking time, so later tariff edits
 * never rewrite history.
 */

export interface ResolvedPricing {
  rule: {
    id: string;
    baseRatePaisa: bigint;
    perKgRatePaisa: bigint;
    volumetricDivisor: number;
  };
  shippingChargePaisa: bigint;
}

function specificity(rule: {
  originServiceAreaId: string | null;
  destinationServiceAreaId: string | null;
}): number {
  return (rule.originServiceAreaId ? 2 : 0) + (rule.destinationServiceAreaId ? 2 : 0);
}

export async function resolvePricing(
  tx: Tx,
  args: {
    shippingServiceId: string;
    originServiceAreaId: string | null;
    destinationServiceAreaId: string | null;
    totalBillableWeightKg: Prisma.Decimal;
  },
): Promise<ResolvedPricing> {
  const now = new Date();
  const candidates = await tx.pricingRule.findMany({
    orderBy: [{ effectiveFrom: "desc" }, { id: "asc" }],
    where: {
      shippingServiceId: args.shippingServiceId,
      isActive: true,
      effectiveFrom: { lte: now },
      OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
      AND: [
        {
          OR: [
            { originServiceAreaId: null },
            ...(args.originServiceAreaId
              ? [{ originServiceAreaId: args.originServiceAreaId }]
              : []),
          ],
        },
        {
          OR: [
            { destinationServiceAreaId: null },
            ...(args.destinationServiceAreaId
              ? [{ destinationServiceAreaId: args.destinationServiceAreaId }]
              : []),
          ],
        },
      ],
    },
  });
  const inBand = candidates.filter((rule) => {
    if (rule.minWeightKg && args.totalBillableWeightKg.lt(rule.minWeightKg)) return false;
    if (rule.maxWeightKg && args.totalBillableWeightKg.gt(rule.maxWeightKg)) return false;
    return true;
  });
  inBand.sort((a, b) => specificity(b) - specificity(a) ||
    Number(!!(b.minWeightKg || b.maxWeightKg)) - Number(!!(a.minWeightKg || a.maxWeightKg)));
  const rule = inBand[0];
  if (!rule) {
    throw new DomainValidationError(
      "No active pricing rule covers this service and route — ask an administrator to configure the tariff before booking",
    );
  }
  return {
    rule: {
      id: rule.id,
      baseRatePaisa: rule.baseRatePaisa,
      perKgRatePaisa: rule.perKgRatePaisa,
      volumetricDivisor: rule.volumetricDivisor,
    },
    shippingChargePaisa: shippingChargePaisa(
      rule.baseRatePaisa,
      rule.perKgRatePaisa,
      args.totalBillableWeightKg,
    ),
  };
}

/** Per-parcel weights from a booked line: declared per-unit weight plus
 *  volumetric weight when dimensions were supplied. */
export function parcelWeights(args: {
  declaredWeightKg: Prisma.Decimal;
  lengthCm?: Prisma.Decimal | null;
  widthCm?: Prisma.Decimal | null;
  heightCm?: Prisma.Decimal | null;
  volumetricDivisor: number;
}): { volumetricKg: Prisma.Decimal | null; billableKg: Prisma.Decimal } {
  const volumetricKg =
    args.lengthCm && args.widthCm && args.heightCm
      ? volumetricWeightKg(args.lengthCm, args.widthCm, args.heightCm, args.volumetricDivisor)
      : null;
  return { volumetricKg, billableKg: billableWeightKg(args.declaredWeightKg, volumetricKg) };
}

/** Active shipping services for booking forms (reference data). */
export async function listShippingServices() {
  return prisma.shippingService.findMany({
    where: { isActive: true },
    orderBy: { code: "asc" },
    select: { id: true, code: true, name: true, estimatedDaysMin: true, estimatedDaysMax: true },
  });
}

// ---------------------------------------------------------------------------
// Pricing / service-area administration (pricing.manage, service_area.manage)
//
// Minimal admin surface: view and edit EXISTING pricing rules and toggle
// service areas. Editing a rule only affects future bookings — the charge
// and winning rule are snapshotted onto each Shipment at booking time, so
// history is never rewritten. Creating new rules/areas stays a seed /
// Super Admin data task for now; every edit here is audit-logged with the
// before/after values.
// ---------------------------------------------------------------------------

export interface PricingRuleView {
  id: string;
  shippingServiceCode: string;
  shippingServiceName: string;
  originAreaName: string | null;
  destinationAreaName: string | null;
  minWeightKg: string | null;
  maxWeightKg: string | null;
  baseRatePaisa: string;
  perKgRatePaisa: string;
  codFeePercent: string | null;
  volumetricDivisor: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  isActive: boolean;
}

export interface ServiceAreaView {
  id: string;
  name: string;
  district: string;
  city: string | null;
  province: string;
  servingWarehouseCode: string;
  servingWarehouseName: string;
  isActive: boolean;
}

export async function listPricingAdmin(actor: ActorContext): Promise<{
  rules: PricingRuleView[];
  areas: ServiceAreaView[];
}> {
  await requirePermAudited(actor, "pricing.manage", "PricingRule");
  const [rules, areas] = await Promise.all([
    prisma.pricingRule.findMany({
      include: {
        shippingService: { select: { code: true, name: true } },
        originServiceArea: { select: { name: true } },
        destinationServiceArea: { select: { name: true } },
      },
      orderBy: [{ shippingService: { code: "asc" } }, { createdAt: "asc" }],
    }),
    prisma.serviceArea.findMany({
      include: { servingWarehouse: { select: { code: true, name: true } } },
      orderBy: [{ district: "asc" }, { name: "asc" }],
    }),
  ]);
  return {
    rules: rules.map((rule) => ({
      id: rule.id,
      shippingServiceCode: rule.shippingService.code,
      shippingServiceName: rule.shippingService.name,
      originAreaName: rule.originServiceArea?.name ?? null,
      destinationAreaName: rule.destinationServiceArea?.name ?? null,
      minWeightKg: rule.minWeightKg?.toString() ?? null,
      maxWeightKg: rule.maxWeightKg?.toString() ?? null,
      baseRatePaisa: rule.baseRatePaisa.toString(),
      perKgRatePaisa: rule.perKgRatePaisa.toString(),
      codFeePercent: rule.codFeePercent?.toString() ?? null,
      volumetricDivisor: rule.volumetricDivisor,
      effectiveFrom: rule.effectiveFrom.toISOString(),
      effectiveTo: rule.effectiveTo?.toISOString() ?? null,
      isActive: rule.isActive,
    })),
    areas: areas.map((area) => ({
      id: area.id,
      name: area.name,
      district: area.district,
      city: area.city,
      province: area.province,
      servingWarehouseCode: area.servingWarehouse.code,
      servingWarehouseName: area.servingWarehouse.name,
      isActive: area.isActive,
    })),
  };
}

export interface UpdatePricingRuleInput {
  /** NPR amounts as decimal strings from the form; converted to paisa. */
  baseRateNpr: string;
  perKgRateNpr: string;
  minWeightKg: string | null;
  maxWeightKg: string | null;
  volumetricDivisor: number;
  isActive: boolean;
}

function nprToPaisa(value: string, label: string): bigint {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || amount > 1_000_000) {
    throw new DomainValidationError(`${label} must be between NPR 0 and NPR 1,000,000`);
  }
  return BigInt(Math.round(amount * 100));
}

function weightOrNull(value: string | null, label: string): Prisma.Decimal | null {
  if (value === null || value.trim() === "") return null;
  const weight = Number(value);
  if (!Number.isFinite(weight) || weight < 0 || weight > 10_000) {
    throw new DomainValidationError(`${label} must be between 0 and 10,000 kg`);
  }
  return new Prisma.Decimal(value.trim());
}

export async function updatePricingRule(
  actor: ActorContext,
  ruleId: string,
  input: UpdatePricingRuleInput,
): Promise<PricingRuleView> {
  await requirePermAudited(actor, "pricing.manage", "PricingRule");
  const baseRatePaisa = nprToPaisa(input.baseRateNpr, "Base rate");
  const perKgRatePaisa = nprToPaisa(input.perKgRateNpr, "Per-kg rate");
  const minWeightKg = weightOrNull(input.minWeightKg, "Minimum weight");
  const maxWeightKg = weightOrNull(input.maxWeightKg, "Maximum weight");
  if (minWeightKg && maxWeightKg && minWeightKg.gt(maxWeightKg)) {
    throw new DomainValidationError("Minimum weight cannot exceed maximum weight");
  }
  if (
    !Number.isInteger(input.volumetricDivisor) ||
    input.volumetricDivisor < 100 ||
    input.volumetricDivisor > 100_000
  ) {
    throw new DomainValidationError("Volumetric divisor must be a whole number between 100 and 100,000");
  }
  const existing = await prisma.pricingRule.findUnique({ where: { id: ruleId } });
  if (!existing) throw new NotFoundError("Pricing rule not found");

  const updated = await prisma.$transaction(async (tx) => {
    const rule = await tx.pricingRule.update({
      where: { id: ruleId },
      data: {
        baseRatePaisa,
        perKgRatePaisa,
        minWeightKg,
        maxWeightKg,
        volumetricDivisor: input.volumetricDivisor,
        isActive: input.isActive,
      },
      include: {
        shippingService: { select: { code: true, name: true } },
        originServiceArea: { select: { name: true } },
        destinationServiceArea: { select: { name: true } },
      },
    });
    await tx.auditLog.create({
      data: {
        actorId: actor.userId,
        actorRole: actor.primaryRole,
        action: "pricing.rule_updated",
        entityType: "PricingRule",
        entityId: rule.id,
        before: {
          baseRatePaisa: existing.baseRatePaisa.toString(),
          perKgRatePaisa: existing.perKgRatePaisa.toString(),
          minWeightKg: existing.minWeightKg?.toString() ?? null,
          maxWeightKg: existing.maxWeightKg?.toString() ?? null,
          volumetricDivisor: existing.volumetricDivisor,
          isActive: existing.isActive,
        },
        after: {
          baseRatePaisa: rule.baseRatePaisa.toString(),
          perKgRatePaisa: rule.perKgRatePaisa.toString(),
          minWeightKg: rule.minWeightKg?.toString() ?? null,
          maxWeightKg: rule.maxWeightKg?.toString() ?? null,
          volumetricDivisor: rule.volumetricDivisor,
          isActive: rule.isActive,
        },
      },
    });
    return rule;
  });
  return {
    id: updated.id,
    shippingServiceCode: updated.shippingService.code,
    shippingServiceName: updated.shippingService.name,
    originAreaName: updated.originServiceArea?.name ?? null,
    destinationAreaName: updated.destinationServiceArea?.name ?? null,
    minWeightKg: updated.minWeightKg?.toString() ?? null,
    maxWeightKg: updated.maxWeightKg?.toString() ?? null,
    baseRatePaisa: updated.baseRatePaisa.toString(),
    perKgRatePaisa: updated.perKgRatePaisa.toString(),
    codFeePercent: updated.codFeePercent?.toString() ?? null,
    volumetricDivisor: updated.volumetricDivisor,
    effectiveFrom: updated.effectiveFrom.toISOString(),
    effectiveTo: updated.effectiveTo?.toISOString() ?? null,
    isActive: updated.isActive,
  };
}

export async function setServiceAreaActive(
  actor: ActorContext,
  areaId: string,
  isActive: boolean,
): Promise<ServiceAreaView> {
  await requirePermAudited(actor, "service_area.manage", "ServiceArea");
  const existing = await prisma.serviceArea.findUnique({ where: { id: areaId } });
  if (!existing) throw new NotFoundError("Service area not found");
  const updated = await prisma.$transaction(async (tx) => {
    const area = await tx.serviceArea.update({
      where: { id: areaId },
      data: { isActive },
      include: { servingWarehouse: { select: { code: true, name: true } } },
    });
    await tx.auditLog.create({
      data: {
        actorId: actor.userId,
        actorRole: actor.primaryRole,
        action: isActive ? "service_area.activated" : "service_area.deactivated",
        entityType: "ServiceArea",
        entityId: area.id,
        warehouseId: area.servingWarehouseId,
        before: { isActive: existing.isActive },
        after: { isActive: area.isActive, name: area.name, district: area.district },
      },
    });
    return area;
  });
  return {
    id: updated.id,
    name: updated.name,
    district: updated.district,
    city: updated.city,
    province: updated.province,
    servingWarehouseCode: updated.servingWarehouse.code,
    servingWarehouseName: updated.servingWarehouse.name,
    isActive: updated.isActive,
  };
}

const routeRates = z.object({
  serviceId: z.string().uuid(),
  originId: z.string().uuid(),
  rates: z.array(z.object({
    destinationId: z.string().uuid(),
    npr: z.string().trim().regex(/^\d{1,7}(?:\.\d{1,2})?$/),
  })).min(1).max(200),
});
export type RouteRates = z.input<typeof routeRates>;

export async function createRouteRates(actor: ActorContext, input: RouteRates) {
  await requirePermAudited(actor, "pricing.manage", "PricingRule");
  if (!actor.roles.includes("SUPER_ADMIN")) throw new AuthorizationError("Super Admin required");
  const parsed = routeRates.safeParse(input);
  if (!parsed.success) throw new DomainValidationError("Choose a route and enter up to 200 valid NPR amounts.");
  const { serviceId, originId, rates } = parsed.data;
  const destinations = rates.map(r => r.destinationId);
  if (new Set(destinations).size !== rates.length) throw new DomainValidationError("Duplicate destination.");
  const ids = [...new Set([originId, ...destinations])];
  const data = rates.map(r => ({
    shippingServiceId: serviceId, originServiceAreaId: originId, destinationServiceAreaId: r.destinationId,
    baseRatePaisa: nprToPaisa(r.npr, "Route fee"), perKgRatePaisa: BigInt(0), createdById: actor.userId,
  }));
  return prisma.$transaction(async tx => {
    // Serialize imports per service so simultaneous submissions cannot create duplicate tariffs.
    const service = await tx.$queryRaw<{id: string}[]>`
      SELECT id FROM app."ShippingService" WHERE id = ${serviceId} AND "isActive" FOR UPDATE`;
    if (!service.length) throw new DomainValidationError("Choose an active service.");
    const areas = await tx.serviceArea.count({ where: {
      id: { in: ids }, isActive: true, servingWarehouse: { status: "ACTIVE" },
    } });
    if (areas !== ids.length) throw new DomainValidationError("Choose active areas with active warehouses.");
    const existing = await tx.pricingRule.findFirst({
      where: { shippingServiceId: serviceId, originServiceAreaId: originId,
        destinationServiceAreaId: { in: destinations }, isActive: true,
        minWeightKg: null, maxWeightKg: null, OR: [{ effectiveTo: null }, { effectiveTo: { gt: new Date() } }] },
      select: { destinationServiceArea: { select: { name: true } } },
    });
    if (existing) throw new DomainValidationError(`Rate already exists for ${existing.destinationServiceArea?.name}. Edit it below or remove that row.`);
    await tx.pricingRule.createMany({ data });
    await tx.auditLog.create({ data: {
      actorId: actor.userId, actorRole: actor.primaryRole, entityType: "PricingRule",
      action: "pricing.routes_created", after: { serviceId, originId, rates },
    } });
    return rates.length;
  });
}
