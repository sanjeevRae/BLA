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
 * Key includes user, roles, the full permission set and every scope
 * id, so a role/permission/membership change produces a different
 * key and never serves data gathered under wider access.
 */

export const HOME_CACHE_TTL_MS = 20_000;
/** Executive/admin/finance/support summaries: counts only, 60s. */
export const HOME_CACHE_TTL_LONG_MS = 60_000;

function actorScopeKey(actor: ActorContext): string {
  return [
    actor.userId,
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
  const value = await cached(
    `home:${name}:${actorScopeKey(actor)}:${extraKey}`,
    ttlMs,
    loader,
    [`home:${actor.userId}`],
  );
  const durationMs = Date.now() - started;
  if (durationMs > 1000) {
    // Slow-load visibility in production logs. Route name + duration
    // only — no user id, no PII, no payload.
    console.warn(`[slow-home] ${name} ${durationMs}ms`);
  }
  return value;
}
