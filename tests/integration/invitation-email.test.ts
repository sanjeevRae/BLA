import { readFileSync } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hash } from "bcryptjs";
import type { PrismaClient } from "@prisma/client";

vi.mock("server-only", () => ({}));

// Mocked mailer: capture invitation emails, control failure per case.
const sendMailMock = vi.fn(
  async (input: { to: string; subject: string; text: string }) => {
    void input;
    return true;
  },
);
vi.mock("@/lib/mailer", () => ({
  sendMail: (input: { to: string; subject: string; text: string }) =>
    sendMailMock(input),
  isMailerConfigured: () => true,
}));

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

let prisma: PrismaClient;
let inv: typeof import("@/server/services/invitations");
let catalog: typeof import("@/lib/permissions/catalog");

let sa1Id: string;
let sa2Id: string;
let adminId: string;

async function actorFor(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: {
      roles: {
        include: {
          role: { include: { permissions: { include: { permission: true } } } },
        },
      },
      memberships: { where: { revokedAt: null }, include: { role: true } },
    },
  });
  if (!user) throw new Error("fixture user missing");
  const roles: string[] = [];
  const permissions = new Set<string>();
  for (const userRole of user.roles) {
    if (!userRole.role.isActive) continue;
    roles.push(userRole.role.code);
    for (const rp of userRole.role.permissions) permissions.add(rp.permission.code);
  }
  return {
    userId: user.id,
    email: user.email,
    fullName: user.fullName,
    status: user.status,
    mustChangePassword: user.mustChangePassword,
    roles: roles as never[],
    primaryRole: catalog.primaryRoleFor(roles as never[]),
    permissions,
    warehouseIds: user.memberships.map((m) => m.warehouseId),
    membershipRoles: user.memberships.map((m) => ({
      warehouseId: m.warehouseId,
      roleCode: m.role.code as never,
    })),
    vendorId: null,
    vendorRole: null,
    driverId: null,
    customerId: null,
    landingPath: catalog.landingPathForRoles(roles as never[]),
  };
}

async function makeUser(label: string, roleCode: string): Promise<string> {
  const user = await prisma.user.create({
    data: {
      email: email(label),
      fullName: `Test ${label}`,
      passwordHash: await hash("fixture-password", 10),
      status: "ACTIVE",
    },
  });
  const role = await prisma.role.findUnique({ where: { code: roleCode } });
  if (!role) throw new Error(`role ${roleCode} not seeded in bla_test`);
  await prisma.userRole.create({ data: { userId: user.id, roleId: role.id } });
  return user.id;
}

function tokenFromLastEmail(): string {
  const call = sendMailMock.mock.calls.at(-1);
  if (!call) throw new Error("no email captured");
  const match = call[0].text.match(/\/accept-invitation\?token=([0-9a-f]+)/);
  if (!match) throw new Error("accept link not found in email body");
  return match[1];
}

beforeAll(async () => {
  ({ prisma } = await import("@/lib/db/prisma"));
  inv = await import("@/server/services/invitations");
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

  sa1Id = await makeUser("inv-sa-one", "SUPER_ADMIN");
  sa2Id = await makeUser("inv-sa-two", "SUPER_ADMIN");
  adminId = await makeUser("inv-admin", "ADMIN");
}, 60_000);

beforeEach(() => {
  sendMailMock.mockReset();
  sendMailMock.mockResolvedValue(true);
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("invitation email delivery", () => {
  it("emails the accept link on create for a non-privileged role", async () => {
    const sa1 = await actorFor(sa1Id);
    const target = email("staff-invitee");
    const created = await inv.createInvitation(sa1, {
      email: target,
      roleCode: "FINANCE",
    });
    expect(created.status).toBe("PENDING");
    expect(created.emailSent).toBe(true);
    expect(sendMailMock).toHaveBeenCalledTimes(1);
    expect(sendMailMock.mock.calls[0][0].to).toBe(target);
    expect(tokenFromLastEmail()).toBe(created.token);
    const audit = await prisma.auditLog.findFirst({
      where: { action: "user.invitation_delivery", entityId: created.invitationId },
      orderBy: { createdAt: "desc" },
    });
    expect((audit?.after as { outcome?: string })?.outcome).toBe("email_sent");
  });

  it("email failure does not fail creation and reports emailSent=false", async () => {
    sendMailMock.mockResolvedValue(false);
    const sa1 = await actorFor(sa1Id);
    const created = await inv.createInvitation(sa1, {
      email: email("no-mail"),
      roleCode: "SUPPORT",
    });
    expect(created.status).toBe("PENDING");
    expect(created.emailSent).toBe(false);
    expect(created.token).toBeTruthy();
  });

  it("super admin invites admin: auto-approved, emailed immediately", async () => {
    const sa1 = await actorFor(sa1Id);
    const target = email("sa-admin-invitee");
    const created = await inv.createInvitation(sa1, {
      email: target,
      roleCode: "ADMIN",
    });
    expect(created.status).toBe("PENDING");
    expect(created.emailSent).toBe(true);
    expect(sendMailMock).toHaveBeenCalledTimes(1);
    expect(sendMailMock.mock.calls[0][0].to).toBe(target);
    expect(tokenFromLastEmail()).toBe(created.token);
    const audit = await prisma.auditLog.findFirst({
      where: { action: "user.invitation_delivery", entityId: created.invitationId },
      orderBy: { createdAt: "desc" },
    });
    expect(
      (audit?.after as { auto_approved_by_super_admin?: boolean })
        ?.auto_approved_by_super_admin,
    ).toBe(true);
  });

  it("admin invites admin: no email, super admins notified, super admin approval rotates token and emails", async () => {
    const admin = await actorFor(adminId);
    const sa2 = await actorFor(sa2Id);
    const target = email("admin-invitee");
    const created = await inv.createInvitation(admin, {
      email: target,
      roleCode: "ADMIN",
    });
    expect(created.status).toBe("PENDING_APPROVAL");
    expect(created.emailSent).toBe(false);
    // Invitee NOT emailed; Super Admins get the approval-needed email.
    expect(sendMailMock.mock.calls.some((c) => c[0].to === target)).toBe(false);
    const saEmails = sendMailMock.mock.calls.filter(
      (c) => c[0].subject.includes("approval needed"),
    );
    expect(saEmails.length).toBeGreaterThan(0);
    expect(saEmails[0][0].text).toContain("/super-admin/users");
    sendMailMock.mockClear();

    const notification = await prisma.notification.findFirst({
      where: { userId: sa2Id, entityId: created.invitationId, channel: "IN_APP" },
      orderBy: { createdAt: "desc" },
    });
    expect(notification).not.toBeNull();
    expect(notification?.title).toContain("approval");

    const approved = await inv.approveInvitation(sa2, created.invitationId);
    expect(approved.status).toBe("PENDING");
    expect(approved.emailSent).toBe(true);
    expect(approved.token).not.toBe(created.token);
    const inviteeMail = sendMailMock.mock.calls.find((c) => c[0].to === target);
    expect(inviteeMail).toBeTruthy();
    expect(inviteeMail![0].text).toContain(`/accept-invitation?token=${approved.token}`);

    // The pre-approval token is dead.
    await expect(
      inv.acceptInvitation({
        token: created.token,
        fullName: "Admin Invitee",
        password: "invitee-password-1",
      }),
    ).rejects.toThrow(inv.INVITATION_GENERIC_REFUSAL);
  });

  it("resend rotates the token, old link dies, new link emailed", async () => {
    const sa1 = await actorFor(sa1Id);
    const target = email("resend-invitee");
    const created = await inv.createInvitation(sa1, {
      email: target,
      roleCode: "FINANCE",
    });
    sendMailMock.mockClear();
    const resent = await inv.resendInvitation(sa1, created.invitationId);
    expect(resent.emailSent).toBe(true);
    expect(resent.token).toBeTruthy();
    expect(resent.token).not.toBe(created.token);
    expect(tokenFromLastEmail()).toBe(resent.token);

    await expect(
      inv.acceptInvitation({
        token: created.token,
        fullName: "Resend Invitee",
        password: "invitee-password-1",
      }),
    ).rejects.toThrow(inv.INVITATION_GENERIC_REFUSAL);

    const accepted = await inv.acceptInvitation({
      token: resent.token as string,
      fullName: "Resend Invitee",
      password: "invitee-password-1",
    });
    expect(accepted.email).toBe(target);
  });

  it("resend on PENDING_APPROVAL reminds super admins and sends no email", async () => {
    const admin = await actorFor(adminId);
    const created = await inv.createInvitation(admin, {
      email: email("admin-remind"),
      roleCode: "ADMIN",
    });
    expect(created.status).toBe("PENDING_APPROVAL");
    sendMailMock.mockClear();
    const resent = await inv.resendInvitation(admin, created.invitationId);
    expect(resent.remindedApprovers).toBe(true);
    expect(resent.emailSent).toBe(false);
    expect(resent.token).toBeNull();
    // Reminder emails go to Super Admins only, never the invitee.
    expect(
      sendMailMock.mock.calls.every((c) => c[0].subject.includes("Reminder")),
    ).toBe(true);
    expect(sendMailMock.mock.calls.length).toBeGreaterThan(0);
    const reminder = await prisma.notification.findFirst({
      where: {
        userId: sa2Id,
        entityId: created.invitationId,
        title: { contains: "Reminder" },
      },
      orderBy: { createdAt: "desc" },
    });
    expect(reminder).not.toBeNull();
  });

  it("admin invites warehouse staff: PENDING_APPROVAL, SA notified in-app + email, invitee not emailed, admin cannot approve, SA approves and emails", async () => {
    const admin = await actorFor(adminId);
    const sa1 = await actorFor(sa1Id);
    const target = email("admin-staff-invitee");
    const created = await inv.createInvitation(admin, {
      email: target,
      roleCode: "WAREHOUSE_STAFF",
    });
    expect(created.status).toBe("PENDING_APPROVAL");
    expect(created.emailSent).toBe(false);
    expect(sendMailMock.mock.calls.some((c) => c[0].to === target)).toBe(false);
    expect(
      sendMailMock.mock.calls.some((c) => c[0].subject.includes("approval needed")),
    ).toBe(true);
    const notification = await prisma.notification.findFirst({
      where: { userId: sa1Id, entityId: created.invitationId, channel: "IN_APP" },
      orderBy: { createdAt: "desc" },
    });
    expect(notification).not.toBeNull();

    // Queue visibility for the Super Admin.
    const queue = await inv.listInvitations(sa1, {
      status: "PENDING_APPROVAL",
      pageSize: 100,
    });
    expect(queue.items.map((i) => i.id)).toContain(created.invitationId);

    // The inviting Admin cannot approve their own invitation.
    await expect(inv.approveInvitation(admin, created.invitationId)).rejects.toThrow();

    sendMailMock.mockClear();
    const approved = await inv.approveInvitation(sa1, created.invitationId);
    expect(approved.status).toBe("PENDING");
    expect(approved.emailSent).toBe(true);
    expect(approved.token).not.toBe(created.token);
    const inviteeMail = sendMailMock.mock.calls.find((c) => c[0].to === target);
    expect(inviteeMail).toBeTruthy();
    expect(inviteeMail![0].text).toContain(`/accept-invitation?token=${approved.token}`);
  });

  it("rejection notifies the inviting Admin in-app and by email", async () => {
    const admin = await actorFor(adminId);
    const sa1 = await actorFor(sa1Id);
    const created = await inv.createInvitation(admin, {
      email: email("admin-rejected-staff"),
      roleCode: "WAREHOUSE_STAFF",
    });
    expect(created.status).toBe("PENDING_APPROVAL");
    sendMailMock.mockClear();
    const rejected = await inv.rejectInvitation(sa1, created.invitationId, "Not needed");
    expect(rejected.status).toBe("REJECTED");
    const notification = await prisma.notification.findFirst({
      where: { userId: adminId, entityId: created.invitationId, channel: "IN_APP" },
      orderBy: { createdAt: "desc" },
    });
    expect(notification?.title).toContain("rejected");
    const adminUser = await prisma.user.findUnique({ where: { id: adminId } });
    expect(
      sendMailMock.mock.calls.some(
        (c) => c[0].to === adminUser!.email && c[0].subject.includes("rejected"),
      ),
    ).toBe(true);
  });
});
