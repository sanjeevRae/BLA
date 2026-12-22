import { readFileSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

// Speed round 5: one-round-trip actor resolution equivalence.
// resolveActorBySessionToken (raw SQL join) must enforce exactly
// what the Auth.js + Prisma chain enforced: revoked/expired
// session, suspended account, idle timeout, MFA pending,
// mustChangePassword, roles/permissions/memberships/scope links.

vi.mock("server-only", () => ({}));

function readEnvVar(name: string): string {
  for (const file of [".env.local", "prisma/.env"]) {
    try {
      const text = readFileSync(path.resolve(process.cwd(), file), "utf8");
      const match = text.match(new RegExp(`^${name}=(.+)$`, "m"));
      if (match) return match[1].trim().replace(/^["']|["']$/g, "");
    } catch {
      // try the next file
    }
  }
  throw new Error(`${name} not found in .env.local or prisma/.env`);
}

const devUrl = readEnvVar("DATABASE_URL");
if (new URL(devUrl).pathname !== "/bla_dev") {
  throw new Error("Integration tests require DATABASE_URL to target bla_dev.");
}
const marker = "/bla_dev";
const idx = devUrl.lastIndexOf(marker);
process.env.DATABASE_URL =
  devUrl.slice(0, idx) + "/bla_test" + devUrl.slice(idx + marker.length);

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
const email = (label: string) => `actor-${label}-${RUN}@test.local`;
const HOUR = 60 * 60 * 1000;

let prisma: PrismaClient;
let resolveActor: typeof import("@/lib/auth/actor-resolution").resolveActorBySessionToken;

const fx = { userId: "", warehouseId: "", token: "" };

async function makeSession(
  userId: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const sessionToken = randomBytes(32).toString("hex");
  await prisma.session.create({
    data: {
      sessionToken,
      userId,
      expires: new Date(Date.now() + 7 * 24 * HOUR),
      lastActivityAt: new Date(),
      ...overrides,
    },
  });
  return sessionToken;
}

beforeAll(async () => {
  const { PrismaClient: PC } = await import("@prisma/client");
  prisma = new PC();
  ({ resolveActorBySessionToken: resolveActor } = await import("@/lib/auth/actor-resolution"));

  const user = await prisma.user.create({
    data: {
      email: email("admin"),
      fullName: "Actor Admin",
      status: "ACTIVE",
      mustChangePassword: true,
      mfaEnabled: true,
    },
  });
  fx.userId = user.id;
  const adminRole = await prisma.role.findUnique({ where: { code: "ADMIN" } });
  const staffRole = await prisma.role.findUnique({
    where: { code: "WAREHOUSE_STAFF" },
  });
  if (!adminRole || !staffRole) throw new Error("roles missing in bla_test");
  await prisma.userRole.create({
    data: { userId: user.id, roleId: adminRole.id },
  });
  const warehouse = await prisma.warehouse.findFirst();
  if (!warehouse) throw new Error("warehouse missing in bla_test");
  fx.warehouseId = warehouse.id;
  await prisma.warehouseMembership.create({
    data: { userId: user.id, warehouseId: warehouse.id, roleId: staffRole.id },
  });
  fx.token = await makeSession(user.id);
});

afterAll(async () => {
  await prisma.session.deleteMany({ where: { userId: fx.userId } });
  await prisma.warehouseMembership.deleteMany({ where: { userId: fx.userId } });
  await prisma.userRole.deleteMany({ where: { userId: fx.userId } });
  await prisma.user.deleteMany({ where: { id: fx.userId } });
  await prisma.$disconnect();
});

describe("one-round-trip actor resolution", () => {
  it("resolves roles, permissions, memberships and flags fresh", async () => {
    const actor = await resolveActor(fx.token);
    expect(actor).not.toBeNull();
    expect(actor!.userId).toBe(fx.userId);
    expect(actor!.roles).toContain("ADMIN");
    expect(actor!.permissions.size).toBeGreaterThan(0);
    expect(actor!.warehouseIds).toContain(fx.warehouseId);
    expect(actor!.membershipRoles).toContainEqual({
      warehouseId: fx.warehouseId,
      roleCode: "WAREHOUSE_STAFF",
    });
    expect(actor!.mustChangePassword).toBe(true);
    expect(actor!.mfaEnrolled).toBe(true);
    // MFA-enrolled privileged user, session not yet verified.
    expect(actor!.mfaPending).toBe(true);
    expect(actor!.landingPath).toBeTruthy();
  });

  it("a background notification read enforces the session without refreshing it", async () => {
    const lastActivityAt = new Date(Date.now() - HOUR);
    const expires = new Date(Date.now() + HOUR);
    const sessionToken = await makeSession(fx.userId, { lastActivityAt, expires });
    expect((await resolveActor(sessionToken, "passive"))?.mfaPending).toBe(true);
    expect(await prisma.session.findUnique({ where: { sessionToken } })).toMatchObject({ lastActivityAt, expires });
    await prisma.session.update({ where: { sessionToken }, data: { revokedAt: new Date() } });
    expect(await resolveActor(sessionToken, "passive")).toBeNull();
  });

  it("unknown token resolves null", async () => {
    expect(await resolveActor(randomBytes(32).toString("hex"))).toBeNull();
  });

  it("expired session resolves null and row is deleted", async () => {
    const token = await makeSession(fx.userId, {
      expires: new Date(Date.now() - HOUR),
    });
    expect(await resolveActor(token)).toBeNull();
    const row = await prisma.session.findUnique({ where: { sessionToken: token } });
    expect(row).toBeNull();
  });

  it("revoked session resolves null", async () => {
    const token = await makeSession(fx.userId, { revokedAt: new Date() });
    expect(await resolveActor(token)).toBeNull();
  });

  it("idle-expired session resolves null and row is deleted", async () => {
    const token = await makeSession(fx.userId, {
      lastActivityAt: new Date(Date.now() - 48 * HOUR),
    });
    expect(await resolveActor(token)).toBeNull();
    const row = await prisma.session.findUnique({ where: { sessionToken: token } });
    expect(row).toBeNull();
  });

  it("suspended account resolves null immediately", async () => {
    await prisma.user.update({
      where: { id: fx.userId },
      data: { status: "SUSPENDED" },
    });
    try {
      expect(await resolveActor(fx.token)).toBeNull();
    } finally {
      await prisma.user.update({
        where: { id: fx.userId },
        data: { status: "ACTIVE" },
      });
    }
  });

  it("MFA-verified session is not pending", async () => {
    const token = await makeSession(fx.userId, { mfaVerifiedAt: new Date() });
    const actor = await resolveActor(token);
    expect(actor).not.toBeNull();
    expect(actor!.mfaPending).toBe(false);
  });
});
