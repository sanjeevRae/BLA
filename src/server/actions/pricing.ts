"use server";

import { revalidatePath } from "next/cache";

import {
  AuthorizationError,
  getActorContext,
  requireAccessGranted,
  type ActorContext,
} from "@/lib/auth/permissions";
import { ConflictError, DomainValidationError, NotFoundError } from "@/lib/errors";
import {
  createRouteRates, type RouteRates,
  setServiceAreaActive,
  updatePricingRule,
  type UpdatePricingRuleInput,
} from "@/server/services/pricing";
import type { ActionResult } from "@/server/actions/warehouses";

async function withActor<T>(fn: (actor: ActorContext) => Promise<T>): Promise<ActionResult<T>> {
  const actor = await getActorContext();
  if (!actor) return { success: false, error: "Authentication required" };
  try {
    requireAccessGranted(actor);
    return { success: true, data: await fn(actor) };
  } catch (error) {
    if (
      error instanceof AuthorizationError ||
      error instanceof NotFoundError ||
      error instanceof ConflictError ||
      error instanceof DomainValidationError
    ) {
      return { success: false, error: error.message };
    }
    throw error;
  }
}

function revalidatePricingPaths(): void {
  revalidatePath("/admin/pricing");
  revalidatePath("/super-admin/pricing");
}

/** Edit an existing pricing rule (pricing.manage). Future bookings only. */
export async function updatePricingRuleAction(ruleId: string, input: UpdatePricingRuleInput) {
  const result = await withActor((actor) => updatePricingRule(actor, ruleId, input));
  if (result.success) revalidatePricingPaths();
  return result;
}

/** Activate / deactivate a service area (service_area.manage). */
export async function setServiceAreaActiveAction(areaId: string, isActive: boolean) {
  const result = await withActor((actor) => setServiceAreaActive(actor, areaId, isActive));
  if (result.success) revalidatePricingPaths();
  return result;
}

export async function createRouteRatesAction(input: RouteRates) {
  const result = await withActor(actor => createRouteRates(actor, input));
  if (result.success) revalidatePricingPaths();
  return result;
}
