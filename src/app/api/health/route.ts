import { NextResponse } from "next/server";

import { prisma } from "@/lib/db/prisma";

/**
 * GET /api/health — Unauthenticated liveness/readiness probe (SELECT 1).
 * Used by the Docker healthcheck and the reverse proxy: 200
 * {status:"ok"} when the database answers, 503 otherwise. No auth
 * and no detail beyond the status word, by design.
 *
 * The probe result is cached for 5s (and concurrent probes share
 * one in-flight query): the Docker healthcheck fires every 30s and
 * anything else polling this route must not compete with real
 * traffic for a pooled connection (app limit 7-8 against the
 * Singapore database). A database that dies is therefore reported
 * at most 5s late, and one that recovers is reported healthy at
 * most 5s late — both far inside the healthcheck's 3-retries x 30s
 * failure window. BLA_CACHE_DISABLED=1 (vitest only; production
 * never sets it) bypasses the cache, matching src/lib/cache.ts.
 */
export const dynamic = "force-dynamic";

const HEALTH_CACHE_TTL_MS = 5_000;

let cachedResult: { ok: boolean; expiresAt: number } | null = null;
let inflight: Promise<boolean> | null = null;

async function probeDatabase(): Promise<boolean> {
  const started = Date.now();
  try {
    await prisma.$queryRaw`SELECT 1`;
    const elapsedMs = Date.now() - started;
    if (elapsedMs >= 1000) console.warn("Slow database health check", { elapsedMs });
    return true;
  } catch {
    console.error("Database health check failed", { elapsedMs: Date.now() - started });
    return false;
  }
}

function result(ok: boolean) {
  return NextResponse.json(
    { status: ok ? "ok" : "error" },
    { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}

export async function GET() {
  if (process.env.BLA_CACHE_DISABLED === "1") {
    const ok = await probeDatabase();
    return result(ok);
  }
  if (cachedResult && cachedResult.expiresAt > Date.now()) {
    const { ok } = cachedResult;
    return result(ok);
  }
  inflight ??= probeDatabase().then((ok) => {
    cachedResult = { ok, expiresAt: Date.now() + HEALTH_CACHE_TTL_MS };
    return ok;
  });
  try {
    const ok = await inflight;
    return result(ok);
  } finally {
    inflight = null;
  }
}
