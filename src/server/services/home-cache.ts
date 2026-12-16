import "server-only";

import { cached } from "@/lib/cache";
import type { ActorContext } from "@/lib/auth/actor";

/**
 * Home-page summary cache (speed rounds 3-4) — 20s TTL, 60s for
 * executive/admin/finance/support count summaries.
 *
 * Staleness tradeoff, accepted by Meena: home counts/summaries may
 * lag reality by up to the TTL (20s, or 60s for the count-only
 * executive/admin/finance/support summaries) on repeat navigation. Mutation
 * paths do NOT read these summaries before acting (payments,
 * settlements, COD, inventory, assignments all re-read authoritative
 * rows), so a stale count can never authorise a wrong write; it can
 * only make a KPI card briefly behind. Detail/list pages are not
 * cached here.
 *
 * Key includes roles, the full permission set and every scope id,
 * so a role/permission/membership change produces a different key
 * and never serves data gathered under wider access.
 *
 * Shared admin entries: getAdminHome / getExecutiveHome are
 * company-wide aggregates gated on report.read_all +
 * booking.read_all; every sub-read scopes by permissions and scope
 * ids (warehouse/vendor/customer/driver), never by the individual
 * user — there is no "my tasks / my name" field in either payload
 * (tasks are queue:"all", activity actor names are data, identical
 * for every reader). Two admins with the same roles, permissions
 * and scope ids therefore receive byte-identical data, so those two
 * summaries key WITHOUT userId and are shared across same-scope
 * admins: the second admin's home load inside the TTL costs zero
 * queries instead of a full ~25-query wave. This cannot leak across
 * scopes — any difference in roles/permissions/scope ids is a
 * different key, and a user whose access changes simply lands on a
 * different key. Every other home (rider/vendor/customer/warehouse/
 * staff/finance/support) keeps userId in the key: those payloads
 * are personal or not proven identical across users.
 */

export const HOME_CACHE_TTL_MS = 20_000;
/** Executive/admin/finance/support summaries: counts only, 60s. */
export const HOME_CACHE_TTL_LONG_MS = 60_000;

/** Summaries proven identical for same-scope users (see header). */
const SHARED_HOME_NAMES: ReadonlySet<string> = new Set([
  "getAdminHome",
  "getExecutiveHome",
]);

function actorScopeKey(actor: ActorContext, shared: boolean): string {
  return [
    ...(shared ? [] : [actor.userId]),
    [...actor.roles].sort().join(","),
    [...actor.permissions].sort().join(","),
    [...actor.warehouseIds].sort().join(","),
    actor.vendorId ?? "-",
    actor.customerId ?? "-",
    actor.driverId ?? "-",
  ].join("|");
}

export async function cachedHome<T>(
  actor: ActorContext,
  name: string,
  extraKey: string,
  loader: () => Promise<T>,
  ttlMs: number = HOME_CACHE_TTL_MS,
): Promise<T> {
  const started = Date.now();
  const shared = SHARED_HOME_NAMES.has(name);
  const value = await cached(
    `home:${name}:${actorScopeKey(actor, shared)}:${extraKey}`,
    ttlMs,
    loader,
    // Shared entries are not one user's to invalidate; a scope
    // change moves that user to a different key instead.
    shared ? [`home:shared:${name}`] : [`home:${actor.userId}`],
  );
  const durationMs = Date.now() - started;
  if (durationMs > 1000) {
    // Slow-load visibility in production logs. Route name + duration
    // only — no user id, no PII, no payload.
    console.warn(`[slow-home] ${name} ${durationMs}ms`);
  }
  return value;
}
