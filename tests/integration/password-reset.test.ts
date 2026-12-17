import { readFileSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hash } from "bcryptjs";
import type { PrismaClient } from "@prisma/client";

// `server-only` throws outside a React Server Component environment.
vi.mock("server-only", () => ({}));

// Mocked mailer: tests control email success/failure per case and
// capture the reset link exactly as the user would receive it.
const sendMailMock = vi.fn(
  async (input: { to: string; subject: string; text: string }) => {
    void input;
    return true;
  },
);
vi.mock("@/lib/mailer", () => ({
  sendMail: (input: { to: string; subject: string; text: string }) => sendMailMock(input),
  isMailerConfigured: () => true,
}));

// Same bla_test targeting pattern as the other integration tests.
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
// Audit rows persist across test runs. Give each run its own IP budget.
const subnet = Math.floor(Math.random() * 65536).toString(16);
const meta = { ipAddress: `2001:db8:${subnet}::1`, userAgent: "vitest" };

let prisma: PrismaClient;
let resetSvc: typeof import("@/server/services/password-reset");
let verifyCredentials: typeof import("@/server/services/authentication").verifyCredentials;
let errors: typeof import("@/lib/errors");
let catalog: typeof import("@/lib/permissions/catalog");

let adminId: string;

async function makeUser(
  label: string,
  password: string,
  opts: {
    roleCode?: string;
    status?: string;
    mustChangePassword?: boolean;
    mfaEnabled?: boolean;
  } = {},
): Promise<string> {
  const user = await prisma.user.create({
    data: {
      email: email(label),
      fullName: `Test ${label}`,
      passwordHash: await hash(password, 10),
      status: opts.status ?? "ACTIVE",
      mustChangePassword: opts.mustChangePassword ?? false,
      mfaEnabled: opts.mfaEnabled ?? false,
      mfaSecretEncrypted: opts.mfaEnabled ? "encrypted-secret-fixture" : null,
      mfaLastUsedCounter: opts.mfaEnabled ? 42 : null,
    },
  });
  if (opts.roleCode) {
    const role = await prisma.role.findUnique({ where: { code: opts.roleCode } });
    if (!role) throw new Error(`role ${opts.roleCode} not seeded in bla_test`);
    await prisma.userRole.create({ data: { userId: user.id, roleId: role.id } });
  }
  return user.id;
}

function tokenFromEmail(): string {
  const call = sendMailMock.mock.calls.at(-1);
  if (!call) throw new Error("no email captured");
  const match = call[0].text.match(/\/reset-password\?token=([0-9a-f]{64})/);
  if (!match) throw new Error("reset link not found in email body");
  return match[1];
}

beforeAll(async () => {
  ({ prisma } = await import("@/lib/db/prisma"));
  resetSvc = await import("@/server/services/password-reset");
  ({ verifyCredentials } = await import("@/server/services/authentication"));
  errors = await import("@/lib/errors");
  catalog = await import("@/lib/permissions/catalog");

  const permissionIdByCode = new Map<string, string>();
  for (const permission of catalog.PERMISSIONS) {
    const row = await prisma.permission.upsert({
      where: { code: permission.code },
      update: { name: permission.name, module: permission.module },
      create: { code: permission.code, name: permission.name, module: permission.module },
    });
    permissionIdByCode.set(permission.code, row.id);
  }
  for (const roleDef of catalog.ROLES) {
    const role = await prisma.role.upsert({
      where: { code: roleDef.code },
      update: { name: roleDef.name },
      create: { code: roleDef.code, name: roleDef.name },
    });
    for (const code of catalog.ROLE_PERMISSIONS[roleDef.code]) {
      const permissionId = permissionIdByCode.get(code);
      if (!permissionId) continue;
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: role.id, permissionId } },
        update: {},
        create: { roleId: role.id, permissionId },
      });
    }
  }

  adminId = await makeUser("reset-admin", "admin-password-1", { roleCode: "ADMIN" });
}, 60_000);

beforeEach(() => {
  sendMailMock.mockReset();
  sendMailMock.mockResolvedValue(true);
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("forgot password request", () => {
  it("emails the reset link directly and stores only the token hash", async () => {
    const userId = await makeUser("emailed", "old-password-1");
    const result = await resetSvc.requestPasswordReset(
      { email: email("emailed") },
      meta,
    );
    expect(result.message).toBe(resetSvc.PASSWORD_RESET_GENERIC_MESSAGE);
    expect(sendMailMock).toHaveBeenCalledTimes(1);
    expect(sendMailMock.mock.calls[0][0].to).toBe(email("emailed"));

    const rawToken = tokenFromEmail();
    const rows = await prisma.verificationToken.findMany({
      where: { identifier: `password-reset:${email("emailed")}` },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].token).toBe(resetSvc.hashPasswordResetToken(rawToken));
    expect(rows[0].token).not.toBe(rawToken);
    expect(rows[0].expires.getTime()).toBeGreaterThan(Date.now());
    expect(rows[0].expires.getTime()).toBeLessThanOrEqual(
      Date.now() + resetSvc.PASSWORD_RESET_TTL_MS + 5_000,
    );

    // Email succeeded: no admin fallback notification for this user.
    const fallback = await prisma.notification.findMany({
      where: { entityId: userId, title: "Password reset requested" },
    });
    expect(fallback).toHaveLength(0);

    // Audit carries no token.
    const audit = await prisma.auditLog.findFirst({
      where: { actorId: userId, action: "auth.password_reset_requested" },
      orderBy: { createdAt: "desc" },
    });
    expect(JSON.stringify(audit)).not.toContain(rawToken);
  }, 30_000);

  it("revokes the token and alerts admins without sharing the link on mail failure", async () => {
    sendMailMock.mockResolvedValue(false);
    const userId = await makeUser("fallback", "old-password-1");
    const result = await resetSvc.requestPasswordReset(
      { email: email("fallback") },
      meta,
    );
    expect(result.message).toBe(resetSvc.PASSWORD_RESET_GENERIC_MESSAGE);

    const notes = await prisma.notification.findMany({
      where: { userId: adminId, entityId: userId, title: "Password reset requested" },
    });
    expect(notes.length).toBeGreaterThanOrEqual(1);
    const rawToken = tokenFromEmail();
    expect(JSON.stringify(notes)).not.toContain(rawToken);
    expect(notes[0].body).not.toContain("/reset-password");
    expect(await prisma.verificationToken.count({
      where: { identifier: `password-reset:${email("fallback")}` },
    })).toBe(0);
    await expect(
      resetSvc.resetPassword({ token: rawToken, newPassword: "brand-new-password" }, meta),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);
  }, 30_000);

  it("keeps a newer emailed link valid when an earlier delivery fails late", async () => {
    await makeUser("late-failure", "old-password-1");
    const input = { email: email("late-failure") };
    sendMailMock.mockImplementationOnce(async () => {
      await resetSvc.requestPasswordReset(input, meta);
      return false;
    });
    await resetSvc.requestPasswordReset(input, meta);
    expect(sendMailMock).toHaveBeenCalledTimes(2);
    const rows = await prisma.verificationToken.findMany({
      where: { identifier: `password-reset:${input.email}` },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].token).toBe(resetSvc.hashPasswordResetToken(tokenFromEmail()));
  });

  it("reserves the email budget across concurrent requests from different IPs", async () => {
    await makeUser("concurrent", "old-password-1");
    const address = email("concurrent");
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      resetSvc.requestPasswordReset(
        { email: i % 2 ? address : address.toUpperCase() },
        { ...meta, ipAddress: `2001:db8:${subnet}::1${i}` },
      ),
    ));
    for (const result of results) expect(result.message).toBe(resetSvc.PASSWORD_RESET_GENERIC_MESSAGE);
    expect(sendMailMock).toHaveBeenCalledTimes(3);
    expect(await prisma.verificationToken.count({
      where: { identifier: `password-reset:${address}` },
    })).toBe(1);
  });

  it("counts unknown addresses toward a shared IP limit across parallel requests", async () => {
    const source = { ...meta, ipAddress: `2001:db8:${subnet}::2` };
    await Promise.all(Array.from({ length: resetSvc.PASSWORD_RESET_IP_LIMIT + 2 }, (_, i) =>
      resetSvc.requestPasswordReset({ email: email(`unknown-${i}`) }, source),
    ));
    expect(await prisma.auditLog.count({
      where: { action: "auth.password_reset_requested", ipAddress: source.ipAddress },
    })).toBe(resetSvc.PASSWORD_RESET_IP_LIMIT);
    await makeUser("ip-limited", "old-password-1");
    const input = { email: email("ip-limited") };
    const blocked = await resetSvc.requestPasswordReset(input, source);
    expect(blocked.message).toBe(resetSvc.PASSWORD_RESET_GENERIC_MESSAGE);
    expect(sendMailMock).not.toHaveBeenCalled();
    await resetSvc.requestPasswordReset(input, meta);
    expect(sendMailMock).toHaveBeenCalledTimes(1);
  });

  it("is enumeration-safe: unknown and suspended emails get the same response, no token, no email", async () => {
    await makeUser("suspended", "old-password-1", { status: "SUSPENDED" });
    for (const target of [email("nobody"), email("suspended")]) {
      const result = await resetSvc.requestPasswordReset({ email: target }, meta);
      expect(result.message).toBe(resetSvc.PASSWORD_RESET_GENERIC_MESSAGE);
      const rows = await prisma.verificationToken.findMany({
        where: { identifier: `password-reset:${target}` },
      });
      expect(rows).toHaveLength(0);
    }
    expect(sendMailMock).not.toHaveBeenCalled();
  }, 30_000);

  it("rate limits to 3 requests per email per hour", async () => {
    await makeUser("limited", "old-password-1");
    for (let i = 0; i < 3; i++) {
      await resetSvc.requestPasswordReset({ email: email("limited") }, meta);
    }
    expect(sendMailMock).toHaveBeenCalledTimes(3);
    const fourth = await resetSvc.requestPasswordReset(
      { email: email("limited") },
      meta,
    );
    expect(fourth.message).toBe(resetSvc.PASSWORD_RESET_GENERIC_MESSAGE);
    expect(sendMailMock).toHaveBeenCalledTimes(3);
  }, 60_000);

  it("a new request invalidates the previous link", async () => {
    await makeUser("reissue", "old-password-1");
    await resetSvc.requestPasswordReset({ email: email("reissue") }, meta);
    const firstToken = tokenFromEmail();
    await resetSvc.requestPasswordReset({ email: email("reissue") }, meta);
    const secondToken = tokenFromEmail();
    expect(secondToken).not.toBe(firstToken);
    await expect(
      resetSvc.resetPassword({ token: firstToken, newPassword: "new-password-9" }, meta),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);
  }, 30_000);
});

describe("password reset redemption", () => {
  it("sets the password, revokes all sessions, clears lockout, keeps MFA, and is single-use", async () => {
    const userId = await makeUser("redeem", "old-password-1", {
      mustChangePassword: true,
      mfaEnabled: true,
    });
    await prisma.user.update({
      where: { id: userId },
      data: { failedLoginAttempts: 4, lockedUntil: new Date(Date.now() + 600_000) },
    });
    await prisma.session.createMany({
      data: [
        { userId, sessionToken: `reset-tok-a-${RUN}`, expires: new Date(Date.now() + 3_600_000) },
        { userId, sessionToken: `reset-tok-b-${RUN}`, expires: new Date(Date.now() + 3_600_000) },
      ],
    });

    await resetSvc.requestPasswordReset({ email: email("redeem") }, meta);
    const rawToken = tokenFromEmail();
    await resetSvc.resetPassword(
      { token: rawToken, newPassword: "brand-new-password-1" },
      meta,
    );

    const user = await prisma.user.findUnique({ where: { id: userId } });
    expect(user?.mustChangePassword).toBe(false);
    expect(user?.failedLoginAttempts).toBe(0);
    expect(user?.lockedUntil).toBeNull();
    // MFA untouched by reset.
    expect(user?.mfaEnabled).toBe(true);
    expect(user?.mfaSecretEncrypted).toBe("encrypted-secret-fixture");
    expect(user?.mfaLastUsedCounter).toBe(42);

    expect(await prisma.session.count({ where: { userId } })).toBe(0);
    expect(
      await prisma.verificationToken.count({
        where: { identifier: `password-reset:${email("redeem")}` },
      }),
    ).toBe(0);

    expect(
      await verifyCredentials(email("redeem"), "brand-new-password-1", meta),
    ).not.toBeNull();
    expect(await verifyCredentials(email("redeem"), "old-password-1", meta)).toBeNull();

    // Single use: replaying the same link fails.
    await expect(
      resetSvc.resetPassword({ token: rawToken, newPassword: "another-password-1" }, meta),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);

    const audit = await prisma.auditLog.findFirst({
      where: { actorId: userId, action: "auth.password_reset_completed" },
    });
    expect(audit).not.toBeNull();
  }, 60_000);

  it("rejects expired and unknown tokens", async () => {
    await makeUser("expired", "old-password-1");
    await resetSvc.requestPasswordReset({ email: email("expired") }, meta);
    const rawToken = tokenFromEmail();
    await prisma.verificationToken.updateMany({
      where: { identifier: `password-reset:${email("expired")}` },
      data: { expires: new Date(Date.now() - 1_000) },
    });
    await expect(
      resetSvc.resetPassword({ token: rawToken, newPassword: "new-password-9" }, meta),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);
    await expect(
      resetSvc.resetPassword(
        { token: "0".repeat(64), newPassword: "new-password-9" },
        meta,
      ),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);
  }, 30_000);

  it("enforces the existing password policy (min 10, different from current)", async () => {
    await makeUser("policy", "old-password-1");
    await resetSvc.requestPasswordReset({ email: email("policy") }, meta);
    const rawToken = tokenFromEmail();
    await expect(
      resetSvc.resetPassword({ token: rawToken, newPassword: "short" }, meta),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);
    await expect(
      resetSvc.resetPassword({ token: rawToken, newPassword: "old-password-1" }, meta),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);
    // Token survives policy rejections and still redeems.
    await resetSvc.resetPassword(
      { token: rawToken, newPassword: "proper-new-password" },
      meta,
    );
  }, 30_000);
});
