import { readFileSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hash } from "bcryptjs";
import type { PrismaClient } from "@prisma/client";
import type { ActorContext } from "@/lib/auth/actor";

import {
  IP_FAILURE_LIMIT,
  MAX_FAILED_ATTEMPTS,
} from "@/lib/auth/login-guard";

/**
 * Lock-gaps audit (team D) race regressions:
 *  - login parallel-batch cap (account + IP reservations),
 *  - transfer approve-vs-reject single winner,
 *  - trip delay-vs-arrive cannot resurrect ARRIVED,
 *  - invitation accept claim binds tokenHash + expiry.
 * Same bla_test bootstrap as the other integration suites.
 */

vi.mock("server-only", () => ({}));

function readDevDatabaseUrl(): string {
  for (const file of [".env.local", "prisma/.env"]) {
    try {
      const text = readFileSync(path.resolve(process.cwd(), file), "utf8");
      const match = text.match(/^DATABASE_URL=(.+)$/m);
      if (match) return match[1].trim().replace(/^[\"']|[\"']$/g, "");
    } catch {
      // try the next file
    }
  }
  throw new Error("DATABASE_URL not found in .env.local or prisma/.env");
}

const devUrl = readDevDatabaseUrl();
if (new URL(devUrl).pathname !== "/bla_dev") {
  throw new Error(
    "Integration tests require DATABASE_URL to target bla_dev (it is rewritten to bla_test).",
  );
}
const marker = "/bla_dev";
const idx = devUrl.lastIndexOf(marker);
process.env.DATABASE_URL =
  devUrl.slice(0, idx) + "/bla_test" + devUrl.slice(idx + marker.length);

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`;
const email = (label: string) => `${label}-${RUN}@test.local`;
const testIp = (host: number) =>
  `198.51.${1 + Math.floor(Math.random() * 250)}.${host}`;

let prisma: PrismaClient;
let verifyCredentials: typeof import("@/server/services/authentication").verifyCredentials;
let transfersSvc: typeof import("@/server/services/transfers");
let tripsSvc: typeof import("@/server/services/trips");
let invitationsSvc: typeof import("@/server/services/invitations");

let adminId: string;
let whA: string;
let whB: string;

function adminActor(permissions: string[]): ActorContext {
  return {
    userId: adminId,
    email: email("admin"),
    fullName: "Lock Gaps Admin",
    status: "ACTIVE",
    mustChangePassword: false,
    roles: ["ADMIN"],
    primaryRole: "ADMIN",
    permissions: new Set(permissions),
    warehouseIds: [whA, whB],
    membershipRoles: [],
    vendorId: null,
    vendorRole: null,
    driverId: null,
    customerId: null,
    landingPath: "/",
  } as ActorContext;
}

async function createWarehouse(label: string): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const letters = Array.from({ length: 3 }, () =>
      String.fromCharCode(65 + Math.floor(Math.random() * 26)),
    ).join("");
    const code = `WH-${letters}-${10 + Math.floor(Math.random() * 90)}`;
    try {
      const wh = await prisma.warehouse.create({
        data: {
          code,
          name: `Lock gaps ${label} ${RUN}`,
          district: "Kathmandu",
          city: "Kathmandu",
          province: "Bagmati",
          status: "ACTIVE",
        },
      });
      return wh.id;
    } catch (e) {
      if ((e as { code?: string }).code !== "P2002") throw e;
    }
  }
  throw new Error("could not allocate a warehouse code");
}

beforeAll(async () => {
  ({ prisma } = await import("@/lib/db/prisma"));
  ({ verifyCredentials } = await import("@/server/services/authentication"));
  transfersSvc = await import("@/server/services/transfers");
  tripsSvc = await import("@/server/services/trips");
  invitationsSvc = await import("@/server/services/invitations");

  const admin = await prisma.user.create({
    data: { email: email("admin"), fullName: "Lock Gaps Admin", status: "ACTIVE" },
  });
  adminId = admin.id;
  whA = await createWarehouse("A");
  whB = await createWarehouse("B");
}, 60_000);

afterAll(async () => {
  await prisma.$disconnect();
});

describe("login parallel-batch cap", () => {
  it(
    "at most MAX_FAILED_ATTEMPTS parallel guesses reach the password compare",
    async () => {
      const userEmail = email("batchcap");
      await prisma.user.create({
        data: {
          email: userEmail,
          fullName: "Batch Cap",
          status: "ACTIVE",
          passwordHash: await hash("correct-horse", 10),
        },
      });
      const batch = MAX_FAILED_ATTEMPTS + 5;
      const results = await Promise.all(
        Array.from({ length: batch }, () =>
          verifyCredentials(userEmail, "wrong", {
            ipAddress: null,
            userAgent: "vitest",
          }),
        ),
      );
      expect(results.every((r) => r === null)).toBe(true);
      const attempts = await prisma.loginAttempt.findMany({
        where: { email: userEmail },
        select: { reason: true },
      });
      // Exactly the cap compared a password (bad_password); the rest
      // were refused by the atomic claim before comparing.
      expect(attempts.filter((a) => a.reason === "bad_password")).toHaveLength(
        MAX_FAILED_ATTEMPTS,
      );
      expect(attempts.filter((a) => a.reason === "locked")).toHaveLength(
        batch - MAX_FAILED_ATTEMPTS,
      );
      const user = await prisma.user.findUnique({ where: { email: userEmail } });
      expect(user?.lockedUntil).not.toBeNull();
      expect(user!.lockedUntil!.getTime()).toBeGreaterThan(Date.now());
    },
    120_000,
  );

  it(
    "at most IP_FAILURE_LIMIT parallel attempts from one IP proceed",
    async () => {
      const ip = testIp(77);
      const target = email("ipbatch");
      const batch = IP_FAILURE_LIMIT + 5;
      await Promise.all(
        Array.from({ length: batch }, () =>
          verifyCredentials(target, "whatever", {
            ipAddress: ip,
            userAgent: "vitest",
          }),
        ),
      );
      const attempts = await prisma.loginAttempt.findMany({
        where: { ipAddress: ip, email: target },
        select: { reason: true },
      });
      expect(attempts).toHaveLength(batch);
      expect(attempts.filter((a) => a.reason === "unknown_user")).toHaveLength(
        IP_FAILURE_LIMIT,
      );
      expect(attempts.filter((a) => a.reason === "ip_throttled")).toHaveLength(
        batch - IP_FAILURE_LIMIT,
      );
      // No reservation is left dangling.
      expect(attempts.some((a) => a.reason === "in_progress")).toBe(false);
    },
    120_000,
  );
});

describe("transfer approve vs reject", () => {
  it("exactly one decision wins", async () => {
    const transfer = await prisma.transfer.create({
      data: {
        transferNumber: `TRF-D-${RUN}`,
        originWarehouseId: whA,
        destinationWarehouseId: whB,
        status: "REQUESTED",
        createdById: adminId,
      },
    });
    const actor = adminActor(["transfer.approve"]);
    const outcomes = await Promise.allSettled([
      transfersSvc.approveTransfer(actor, transfer.id),
      transfersSvc.rejectTransfer(actor, transfer.id, "not this lane"),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((o) => o.status === "rejected")).toHaveLength(1);
    const fresh = await prisma.transfer.findUniqueOrThrow({
      where: { id: transfer.id },
    });
    expect(["APPROVED", "REJECTED"]).toContain(fresh.status);
    if (fresh.status === "APPROVED") {
      expect(fresh.approvedById).toBe(adminId);
    }
  }, 180_000);
});

describe("trip delay vs arrive", () => {
  it("delay racing arrival never resurrects an ARRIVED trip", async () => {
    const driverUser = await prisma.user.create({
      data: { email: email("driver"), fullName: "Driver", status: "ACTIVE" },
    });
    const driver = await prisma.driver.create({
      data: {
        userId: driverUser.id,
        homeWarehouseId: whA,
        licenseNumber: `LIC-${RUN}`,
        licenseExpiry: new Date(Date.now() + 365 * 24 * 3600 * 1000),
      },
    });
    const vehicle = await prisma.vehicle.create({
      data: { registration: `REG-${RUN}`, type: "TRUCK", homeWarehouseId: whA },
    });
    const transfer = await prisma.transfer.create({
      data: {
        transferNumber: `TRF-DT-${RUN}`,
        originWarehouseId: whA,
        destinationWarehouseId: whB,
        status: "IN_TRANSIT",
        createdById: adminId,
        driverId: driver.id,
        vehicleId: vehicle.id,
      },
    });
    const trip = await prisma.trip.create({
      data: {
        tripNumber: `TRIP-D-${RUN}`,
        transferId: transfer.id,
        driverId: driver.id,
        vehicleId: vehicle.id,
        status: "IN_TRANSIT",
      },
    });
    await prisma.transfer.update({
      where: { id: transfer.id },
      data: { tripId: trip.id },
    });

    const actor = adminActor(["trip.update_progress"]);
    const outcomes = await Promise.allSettled([
      tripsSvc.arriveTrip(actor, trip.id),
      tripsSvc.reportTripDelay(actor, trip.id, { reason: "traffic" }),
    ]);
    // Arrival always lands (from IN_TRANSIT or DELAYED); the delay
    // either landed first or conflicted — never after.
    expect(outcomes[0].status).toBe("fulfilled");
    const fresh = await prisma.trip.findUniqueOrThrow({ where: { id: trip.id } });
    expect(fresh.status).toBe("ARRIVED");

    // And a DELAYED snapshot cannot resume an arrived trip.
    await expect(tripsSvc.resumeTrip(actor, trip.id)).rejects.toThrow();
    const after = await prisma.trip.findUniqueOrThrow({ where: { id: trip.id } });
    expect(after.status).toBe("ARRIVED");
  }, 180_000);
});

describe("invitation accept claim", () => {
  async function makeInvitation(expiresAt: Date) {
    let role = await prisma.role.findFirst({ where: { code: "RIDER" } });
    role ??= await prisma.role.create({
      data: { code: "RIDER", name: "Rider" },
    });
    const token = `tok-${RUN}-${Math.random().toString(36).slice(2)}-padding-padding`;
    const invitation = await prisma.userInvitation.create({
      data: {
        email: email("invitee"),
        roleId: role.id,
        tokenHash: invitationsSvc.hashInvitationToken(token),
        invitedById: adminId,
        expiresAt,
        status: "PENDING",
      },
    });
    return { token, invitation };
  }

  it("parallel accepts of one token: exactly one wins", async () => {
    const { token, invitation } = await makeInvitation(
      new Date(Date.now() + 3600_000),
    );
    const input = { token, fullName: "Invitee One", password: "a-strong-password-1" };
    const outcomes = await Promise.allSettled([
      invitationsSvc.acceptInvitation(input),
      invitationsSvc.acceptInvitation(input),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((o) => o.status === "rejected")).toHaveLength(1);
    const fresh = await prisma.userInvitation.findUniqueOrThrow({
      where: { id: invitation.id },
    });
    expect(fresh.status).toBe("ACCEPTED");
  }, 60_000);

  it("expiry passing during password hashing refuses the claim", async () => {
    // Expires almost immediately: the snapshot check passes, bcrypt
    // hashing outlives the expiry, and the claim (expiresAt > now)
    // must miss instead of accepting on stale facts.
    const { token, invitation } = await makeInvitation(
      new Date(Date.now() + 50),
    );
    await expect(
      invitationsSvc.acceptInvitation({
        token,
        fullName: "Invitee Two",
        password: "a-strong-password-1",
      }),
    ).rejects.toThrow(invitationsSvc.INVITATION_GENERIC_REFUSAL);
    const fresh = await prisma.userInvitation.findUniqueOrThrow({
      where: { id: invitation.id },
    });
    expect(fresh.status).not.toBe("ACCEPTED");
  }, 60_000);
});
