import "server-only";

import { cached } from "@/lib/cache";
import type { ActorContext } from "@/lib/auth/actor";

/**
 * Home-page summary cache (speed round 3) — 20s TTL.
 *
 * Staleness tradeoff, accepted by Meena: home counts/summaries may
 * lag reality by up to 20 seconds on repeat navigation. Mutation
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
): Promise<T> {
  const started = Date.now();
  const value = await cached(
    `home:${name}:${actorScopeKey(actor)}:${extraKey}`,
    HOME_CACHE_TTL_MS,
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
