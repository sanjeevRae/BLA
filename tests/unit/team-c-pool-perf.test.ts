import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

/**
 * Team C (pool/perf/infra) targeted tests: cron connection-limit
 * rewrite, notification fan-out batching, shared admin home/list
 * cache keys, streaming upload cap, health-probe cache.
 */

const mockState = vi.hoisted(() => ({
  healthQueries: 0,
  healthOk: true,
}));

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    $queryRaw: async () => {
      mockState.healthQueries += 1;
      if (!mockState.healthOk) throw new Error("down");
      return [{ "?column?": 1 }];
    },
  },
}));

import { withCronConnectionLimit } from "../../scripts/cron-env";
import { collectUploadBytes, MAX_FILE_BYTES } from "@/server/services/files";
import { notifyUsersInTx } from "@/server/services/notifications";
import { cachedHome } from "@/server/services/home-cache";
import { cachedAdminList } from "@/server/services/list-cache";
import { cacheClearForTests } from "@/lib/cache";
import type { ActorContext } from "@/lib/auth/actor";

afterEach(() => {
  cacheClearForTests();
  vi.resetModules();
  mockState.healthQueries = 0;
  mockState.healthOk = true;
  process.env.BLA_CACHE_DISABLED = "1";
});

describe("withCronConnectionLimit", () => {
  it("rewrites the app limit to the cron limit and defaults pool_timeout", () => {
    const out = new URL(
      withCronConnectionLimit(
        "postgresql://u:p@host:5432/postgres?schema=app&connection_limit=8",
        "2",
      ),
    );
    expect(out.searchParams.get("connection_limit")).toBe("2");
    expect(out.searchParams.get("pool_timeout")).toBe("20");
    expect(out.searchParams.get("schema")).toBe("app");
  });

  it("keeps an explicit pool_timeout and adds a limit when absent", () => {
    const out = new URL(
      withCronConnectionLimit(
        "postgresql://u:p@host:5432/postgres?schema=app&pool_timeout=5",
        "2",
      ),
    );
    expect(out.searchParams.get("connection_limit")).toBe("2");
    expect(out.searchParams.get("pool_timeout")).toBe("5");
  });

  it("returns an unparseable URL untouched", () => {
    expect(withCronConnectionLimit("not a url", "2")).toBe("not a url");
  });
});

describe("notifyUsersInTx batching", () => {
  function fakeDb(disabledFor: string[]) {
    const calls = { prefQueries: 0, inserts: [] as { data: unknown[] }[] };
    const db = {
      notificationPreference: {
        findMany: async () => {
          calls.prefQueries += 1;
          return disabledFor.map((userId) => ({ userId }));
        },
      },
      notification: {
        createMany: async (args: { data: unknown[] }) => {
          calls.inserts.push(args);
          return { count: args.data.length };
        },
      },
    };
    return { db, calls };
  }

  it("one preference query + one insert for N users, dedupe keys unchanged", async () => {
    const { db, calls } = fakeDb(["u2"]);
    const created = await notifyUsersInTx(
      db as never,
      ["u1", "u2", "u3", "u1"],
      {
        category: "DAILY_OPS_SUMMARY" as never,
        title: "t",
        body: "b",
        dedupeKey: "ops-daily:2026-12-16",
        channels: ["IN_APP"],
      },
    );
    expect(calls.prefQueries).toBe(1);
    expect(calls.inserts).toHaveLength(1);
    // u2 suppressed by preference, duplicate u1 collapsed.
    expect(created).toBe(2);
    const keys = (calls.inserts[0]!.data as { dedupeKey: string }[]).map(
      (r) => r.dedupeKey,
    );
    expect(keys).toEqual([
      "ops-daily:2026-12-16:u1:IN_APP",
      "ops-daily:2026-12-16:u3:IN_APP",
    ]);
  });

  it("chunks large fan-outs at 500 rows", async () => {
    const { db, calls } = fakeDb([]);
    const ids = Array.from({ length: 1200 }, (_, i) => `u${i}`);
    const created = await notifyUsersInTx(db as never, ids, {
      category: "DAILY_OPS_SUMMARY" as never,
      title: "t",
      body: "b",
      dedupeKey: "k",
    });
    expect(created).toBe(1200);
    expect(calls.inserts.map((c) => c.data.length)).toEqual([500, 500, 200]);
  });
});

function actor(overrides: Partial<ActorContext>): ActorContext {
  return {
    userId: "admin-1",
    email: "a@example.com",
    fullName: "Admin One",
    status: "ACTIVE",
    mustChangePassword: false,
    mfaEnrolled: true,
    mfaEnrolmentRequired: false,
    mfaPending: false,
    roles: ["ADMIN"],
    primaryRole: "ADMIN",
    permissions: new Set(["report.read_all", "booking.read_all"]),
    warehouseIds: [],
    membershipRoles: [],
    vendorId: null,
    vendorRole: null,
    driverId: null,
    customerId: null,
    landingPath: "/admin",
    ...overrides,
  } as ActorContext;
}

describe("shared admin cache keys", () => {
  it("admin home is shared across same-scope admins, not across scopes", async () => {
    delete process.env.BLA_CACHE_DISABLED;
    let loads = 0;
    const loader = async () => ++loads;
    const a1 = actor({});
    const a2 = actor({ userId: "admin-2", email: "b@example.com" });
    const narrower = actor({
      userId: "admin-3",
      permissions: new Set(["report.read_all"]),
    });
    expect(await cachedHome(a1, "getAdminHome", "", loader, 60_000)).toBe(1);
    // Same roles/permissions/scope, different user: cache hit.
    expect(await cachedHome(a2, "getAdminHome", "", loader, 60_000)).toBe(1);
    // Different permission set: different key, fresh load.
    expect(await cachedHome(narrower, "getAdminHome", "", loader, 60_000)).toBe(2);
    expect(loads).toBe(2);
  });

  it("non-admin homes stay per-user", async () => {
    delete process.env.BLA_CACHE_DISABLED;
    let loads = 0;
    const loader = async () => ++loads;
    const a1 = actor({});
    const a2 = actor({ userId: "admin-2" });
    expect(await cachedHome(a1, "getVendorHome", "", loader)).toBe(1);
    expect(await cachedHome(a2, "getVendorHome", "", loader)).toBe(2);
  });

  it("admin lists are shared across same-scope admins", async () => {
    delete process.env.BLA_CACHE_DISABLED;
    let loads = 0;
    const loader = async () => ++loads;
    const a1 = actor({});
    const a2 = actor({ userId: "admin-2" });
    expect(await cachedAdminList(a1, "bookings", { page: 1 }, loader)).toBe(1);
    expect(await cachedAdminList(a2, "bookings", { page: 1 }, loader)).toBe(1);
    expect(await cachedAdminList(a2, "bookings", { page: 2 }, loader)).toBe(2);
  });
});

describe("collectUploadBytes streaming cap", () => {
  it("collects chunks under the cap", async () => {
    async function* body() {
      yield new Uint8Array([1, 2, 3]);
      yield new Uint8Array([4, 5]);
    }
    const bytes = await collectUploadBytes(body());
    expect([...bytes]).toEqual([1, 2, 3, 4, 5]);
  });

  it("aborts as soon as the cap is passed, without draining the body", async () => {
    let yielded = 0;
    async function* body() {
      for (let i = 0; i < 100; i++) {
        yielded += 1;
        yield new Uint8Array(1024 * 1024); // 1 MB chunks
      }
    }
    await expect(collectUploadBytes(body())).rejects.toThrow(/too large/i);
    // Cut off at 10 MB + 1 chunk, not after all 100 MB.
    expect(yielded).toBe(11);
    expect(MAX_FILE_BYTES).toBe(10 * 1024 * 1024);
  });

  it("cancels a web ReadableStream that exceeds the cap", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(6 * 1024 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(collectUploadBytes(stream)).rejects.toThrow(/too large/i);
    expect(cancelled).toBe(true);
  });
});

describe("health probe cache", () => {
  it("serves repeat probes from the 5s cache", async () => {
    delete process.env.BLA_CACHE_DISABLED;
    const { GET: health } = await import("@/app/api/health/route");
    expect((await health()).status).toBe(200);
    expect((await health()).status).toBe(200);
    expect(mockState.healthQueries).toBe(1);
  });

  it("caches failures too, so a down DB is not hammered", async () => {
    delete process.env.BLA_CACHE_DISABLED;
    const { GET: health } = await import("@/app/api/health/route");
    mockState.healthOk = false;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await health()).status).toBe(503);
    expect((await health()).status).toBe(503);
    expect(mockState.healthQueries).toBe(1);
  });
});
