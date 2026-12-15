import { NextResponse } from "next/server";

import { prisma } from "@/lib/db/prisma";

/**
 * GET /api/health — Unauthenticated liveness/readiness probe (SELECT 1).
 * Used by the Docker healthcheck and the reverse proxy: 200
 * {status:"ok"} when the database answers, 503 otherwise. No auth
 * and no detail beyond the status word, by design.
 */
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return NextResponse.json({ status: "ok" });
  } catch (error) {
    console.error("Health check failed: database unreachable", error);
    return NextResponse.json({ status: "error" }, { status: 503 });
  }
}
