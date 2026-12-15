/**
 * NOTE: no `server-only` import — this is a pure utility with no
 * secrets, unit-tested directly; every caller is already a
 * server-only module, so it never reaches a client bundle.
 *
 *
 * In-process TTL cache (speed round 3).
 *
 * Why: the app server (EU) and PostgreSQL (Singapore) are ~160-260ms
 * apart, and every Prisma query costs multiple network round trips.
 * Repeat navigation therefore re-pays seconds for data that barely
 * changes. This cache holds ONLY short-lived read summaries and
 * reference/scope data whose staleness window is documented at each
 * call site.
 *
 * NEVER cache here: session validity, mustChangePassword / MFA
 * flags, balances or COD amounts used to decide a mutation, payment
 * / settlement / inventory / assignment state, or anything a write
 * path reads before acting. Those stay fresh database reads.
 *
 * Single-container deployment, so in-process is consistent. If the
 * app ever scales to replicas, TTLs bound staleness and keys are
 * scope-derived server-side, so worst case is a slightly stale
 * summary — never another user's data.
 */

type Entry = {
  value: unknown;
  expiresAt: number;
  tags: string[];
};

const MAX_ENTRIES = 2000;
const store = new Map<string, Entry>();

function prune(now: number): void {
  for (const [key, entry] of store) {
    if (entry.expiresAt <= now) store.delete(key);
  }
  // Hard bound: evict oldest-inserted until under the cap.
  while (store.size >= MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

export function cacheGet<T>(key: string): T | undefined {
  const entry = store.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    store.delete(key);
    return undefined;
  }
  return entry.value as T;
}

export function cacheSet<T>(
  key: string,
  value: T,
  ttlMs: number,
  tags: string[] = [],
): void {
  prune(Date.now());
  store.set(key, { value, expiresAt: Date.now() + ttlMs, tags });
}

/** Invalidate one exact key. */
export function cacheDelete(key: string): void {
  store.delete(key);
}

/** Invalidate every key starting with `prefix`. */
export function cacheInvalidatePrefix(prefix: string): void {
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) store.delete(key);
  }
}

/** Invalidate every entry carrying `tag`. */
export function cacheInvalidateTag(tag: string): void {
  for (const [key, entry] of store) {
    if (entry.tags.includes(tag)) store.delete(key);
  }
}

/**
 * Read-through helper. Concurrent misses for the same key share one
 * loader promise, so a burst of navigations cannot stampede the
 * database with duplicate summary queries.
 */
const inflight = new Map<string, Promise<unknown>>();

export async function cached<T>(
  key: string,
  ttlMs: number,
  loader: () => Promise<T>,
  tags: string[] = [],
): Promise<T> {
  // Test suites plant rows then read summaries in the same process;
  // a 20s TTL would make freshness assertions meaningless. Vitest
  // sets BLA_CACHE_DISABLED=1 (vitest.config.ts); production never
  // sets it. The cache unit tests delete it to exercise real TTLs.
  if (process.env.BLA_CACHE_DISABLED === "1") return loader();
  const hit = cacheGet<T>(key);
  if (hit !== undefined) return hit;
  const pending = inflight.get(key) as Promise<T> | undefined;
  if (pending) return pending;
  const promise = (async () => {
    const value = await loader();
    cacheSet(key, value, ttlMs, tags);
    return value;
  })();
  inflight.set(key, promise);
  try {
    return await promise;
  } finally {
    inflight.delete(key);
  }
}

/** Test hook: drop everything. */
export function cacheClearForTests(): void {
  store.clear();
  inflight.clear();
}

/**
 * Drop cached actor scope links + home summaries for one user.
 * Call after role/membership/link mutations so the 30s/20s
 * staleness windows close immediately for admin-driven changes.
 */
export function invalidateActorCaches(userId: string): void {
  cacheInvalidateTag(`actor-scope:${userId}`);
  cacheInvalidateTag(`home:${userId}`);
}

/** Drop the role->permission catalogue cache (60s TTL). */
export function invalidateRoleGrantsCache(): void {
  cacheInvalidateTag("role-grants");
}
