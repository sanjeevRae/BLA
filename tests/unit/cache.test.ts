import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  cacheClearForTests,
  cacheDelete,
  cacheGet,
  cacheInvalidatePrefix,
  cacheInvalidateTag,
  cacheSet,
  cached,
} from "@/lib/cache";

/** In-process TTL cache (speed round 3) — semantics the home/scope
 *  caching relies on: expiry, prefix/tag invalidation, stampede
 *  sharing, and errors never being cached. */

describe("ttl cache", () => {
  beforeEach(() => {
    delete process.env.BLA_CACHE_DISABLED;
    vi.useFakeTimers();
    cacheClearForTests();
  });
  afterEach(() => {
    process.env.BLA_CACHE_DISABLED = "1";
    vi.useRealTimers();
  });

  it("returns a value before expiry and misses after", () => {
    cacheSet("k", 42, 1000);
    expect(cacheGet("k")).toBe(42);
    vi.advanceTimersByTime(1001);
    expect(cacheGet("k")).toBeUndefined();
  });

  it("delete removes one key only", () => {
    cacheSet("a", 1, 1000);
    cacheSet("b", 2, 1000);
    cacheDelete("a");
    expect(cacheGet("a")).toBeUndefined();
    expect(cacheGet("b")).toBe(2);
  });

  it("prefix invalidation removes matching keys only", () => {
    cacheSet("home:u1:x", 1, 1000);
    cacheSet("home:u2:x", 2, 1000);
    cacheInvalidatePrefix("home:u1:");
    expect(cacheGet("home:u1:x")).toBeUndefined();
    expect(cacheGet("home:u2:x")).toBe(2);
  });

  it("tag invalidation removes tagged entries across keys", () => {
    cacheSet("home:getAdminHome:u1", 1, 1000, ["home:u1"]);
    cacheSet("actor-scope:vendor:u1", 2, 1000, ["actor-scope:u1"]);
    cacheSet("home:getAdminHome:u2", 3, 1000, ["home:u2"]);
    cacheInvalidateTag("home:u1");
    expect(cacheGet("home:getAdminHome:u1")).toBeUndefined();
    expect(cacheGet("actor-scope:vendor:u1")).toBe(2);
    expect(cacheGet("home:getAdminHome:u2")).toBe(3);
  });

  it("cached() loads once, then serves the cached value", async () => {
    const loader = vi.fn(async () => "value");
    await expect(cached("k", 1000, loader)).resolves.toBe("value");
    await expect(cached("k", 1000, loader)).resolves.toBe("value");
    expect(loader).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1001);
    await expect(cached("k", 1000, loader)).resolves.toBe("value");
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("concurrent misses share one loader (no stampede)", async () => {
    let resolve!: (v: string) => void;
    const loader = vi.fn(
      () => new Promise<string>((r) => { resolve = r; }),
    );
    const a = cached("k", 1000, loader);
    const b = cached("k", 1000, loader);
    resolve("shared");
    await expect(a).resolves.toBe("shared");
    await expect(b).resolves.toBe("shared");
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("loader errors are not cached", async () => {
    const loader = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("db down"))
      .mockResolvedValueOnce("ok");
    await expect(cached("k", 1000, loader)).rejects.toThrow("db down");
    await expect(cached("k", 1000, loader)).resolves.toBe("ok");
    expect(loader).toHaveBeenCalledTimes(2);
  });
});
