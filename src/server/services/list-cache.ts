import "server-only";

import { cached } from "@/lib/cache";
import type { ActorContext } from "@/lib/auth/actor";

/**
 * List-page cache (speed round 4) — 15s TTL, SUPER_ADMIN/ADMIN only.
 *
 * Why: EU app server <-> Singapore PostgreSQL round trips make every
 * uncached list navigation pay seconds, and connection_limit=10
 * saturates when navigations overlap. Repeat list visits inside 15s
 * serve from memory instead of re-querying.
 *
 * Staleness: TTL-only invalidation. A create/update may take up to
 * 15s to appear in a cached admin list. Detail pages and every
 * mutation path read authoritative rows fresh, so a stale list row
 * can never authorise a wrong write. Non-admin actors bypass the
 * cache entirely (their lists are scope-sensitive operational work).
 *
 * Key: list name + roles + permissions + scope ids + the full
 * filter/page query, so different filters/pages/scopes never share
 * an entry and a permission change changes the key. userId is
 * deliberately NOT in the key: this cache only serves
 * SUPER_ADMIN/ADMIN actors, and every cached list (warehouses,
 * customers, vendors, bookings, drivers, vehicles) scopes by
 * permissions/scope ids, never by the individual admin — no cached
 * loader filters on actor.userId (verified at each call site;
 * userId appears in those services only as audit/createdBy writes).
 * Same-scope admins therefore share one entry instead of each
 * paying the full list wave; any scope difference is a different
 * key, so nothing crosses scopes.
 */

export const LIST_CACHE_TTL_MS = 15_000;
export const LIVE_OPS_CACHE_TTL_MS = 10_000;

function actorScopeKey(actor: ActorContext): string {
  return [
    [...actor.roles].sort().join(","),
    [...actor.permissions].sort().join(","),
    [...actor.warehouseIds].sort().join(","),
    actor.vendorId ?? "-",
    actor.customerId ?? "-",
    actor.driverId ?? "-",
  ].join("|");
}

function stableQueryKey(query: unknown): string {
  if (query === null || typeof query !== "object") return String(query ?? "");
  const entries = Object.entries(query as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

function isAdmin(actor: ActorContext): boolean {
  return actor.roles.includes("SUPER_ADMIN") || actor.roles.includes("ADMIN");
}

/** Slow-load visibility (round 5): name + duration only, no PII. */
async function timed<T>(name: string, loader: () => Promise<T>): Promise<T> {
  const started = Date.now();
  const value = await loader();
  const durationMs = Date.now() - started;
  if (durationMs > 1000) console.warn(`[slow-list] ${name} ${durationMs}ms`);
  return value;
}

/** 15s cache for super-admin/admin list pages; others bypass. */
export async function cachedAdminList<T>(
  actor: ActorContext,
  name: string,
  query: unknown,
  loader: () => Promise<T>,
): Promise<T> {
  if (!isAdmin(actor)) return timed(name, loader);
  return timed(name, () =>
    cached(
      `list:${name}:${actorScopeKey(actor)}:${stableQueryKey(query)}`,
      LIST_CACHE_TTL_MS,
      loader,
      [`list:${name}`],
    ),
  );
}

/**
 * 10s board-snapshot cache for Live Operations, keyed by actor
 * scope + filter. Polling interval is 50s, so this mainly absorbs
 * initial-load + preview + board overlap; positions may lag the
 * database by up to 10s, inside the existing freshness windows
 * (Fresh <=5min). Custody/scan state is never read from here.
 */
export async function cachedLiveOps<T>(
  actor: ActorContext,
  query: unknown,
  loader: () => Promise<T>,
): Promise<T> {
  return timed("live-operations", () =>
    cached(
      // Live-ops stays per-user: its board is not proven identical
      // across same-scope actors the way the admin lists are.
      `liveops:${actor.userId}:${actorScopeKey(actor)}:${stableQueryKey(query)}`,
      LIVE_OPS_CACHE_TTL_MS,
      loader,
      ["liveops"],
    ),
  );
}
