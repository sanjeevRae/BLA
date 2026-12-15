import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

/**
 * File storage (server disk) integration tests against bla_test
 * with the in-memory storage driver: upload validation (magic-byte
 * sniffing, size cap, purpose allowlists), per-purpose upload
 * permissions, vendor self-scoping, download permission checks,
 * and the vendor-document link taking metadata from the FileAsset.
 */

function loadEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (match) out[match[1]] = match[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const email = (label: string) => `files-${label}-${RUN}@bla.test`;

let prisma: import("@prisma/client").PrismaClient;
let filesSvc: typeof import("@/server/services/files");
let vendorsSvc: typeof import("@/server/services/vendors");
let errors: typeof import("@/lib/errors");
let actorErrors: typeof import("@/lib/auth/actor");
let catalog: typeof import("@/lib/permissions/catalog");

let adminActor: Awaited<ReturnType<typeof actorFor>>;
let riderActor: Awaited<ReturnType<typeof actorFor>>;
let financeActor: Awaited<ReturnType<typeof actorFor>>;
let vendorOwnerActor: Awaited<ReturnType<typeof actorFor>>;
let otherVendorOwnerActor: Awaited<ReturnType<typeof actorFor>>;
let vendorId: string;
let otherVendorId: string;
let adminUserId: string;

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
  const vendorLink = await prisma.vendorUser.findFirst({
    where: { userId: user.id, isActive: true, vendor: { isActive: true } },
    orderBy: { createdAt: "asc" },
  });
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
    vendorId: vendorLink?.vendorId ?? null,
    vendorRole: vendorLink?.vendorRole ?? null,
    driverId: null,
    customerId: null,
    landingPath: catalog.landingPathForRoles(roles as never[]),
  };
}

async function makeUser(label: string, roleCode: string): Promise<string> {
  const { hash } = await import("bcryptjs");
  const user = await prisma.user.create({
    data: {
      email: email(label),
      fullName: `Files ${label}`,
      passwordHash: await hash("Fixture#2026", 10),
      status: "ACTIVE",
      emailVerifiedAt: new Date(),
    },
  });
  const role = await prisma.role.findUnique({ where: { code: roleCode } });
  if (!role) throw new Error(`role missing: ${roleCode}`);
  await prisma.userRole.create({
    data: { userId: user.id, roleId: role.id, assignedById: adminUserId ?? user.id },
  });
  return user.id;
}

async function makeVendor(label: string): Promise<{ vendorId: string; ownerActor: typeof adminActor }> {
  const view = await vendorsSvc.createVendor(adminActor, {
    businessName: `Files ${label} ${RUN}`,
    contactName: `${label} Contact`,
    email: email(label),
    phone: `97798${String(Date.now() % 100000).padStart(5, "0")}${label.length}${Math.floor(Math.random() * 10)}`,
    billingPreference: "COD_OFFSET",
    creditLimitPaisa: null,
    registrationNumber: null,
  });
  const ownerId = await makeUser(`${label}-owner`, "VENDOR");
  await prisma.vendorUser.create({
    data: { vendorId: view.id, userId: ownerId, vendorRole: "OWNER", invitedById: adminUserId },
  });
  return { vendorId: view.id, ownerActor: await actorFor(ownerId) };
}

const pdfBytes = () => new TextEncoder().encode("%PDF-1.4\n% fixture\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
const jpegBytes = () =>
  new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

beforeAll(async () => {
  const root = process.cwd();
  const env = {
    ...loadEnvFile(join(root, "prisma/.env")),
    ...loadEnvFile(join(root, ".env.local")),
  };
  const url = env.DATABASE_URL ?? "";
  if (!url.includes("/bla_dev")) throw new Error("Expected the bla_dev DATABASE_URL");
  process.env.DATABASE_URL = url.replace("/bla_dev", "/bla_test");
  process.env.FILE_STORAGE_DRIVER = "memory";

  const clientModule = await import("@prisma/client");
  prisma = new clientModule.PrismaClient();
  filesSvc = await import("@/server/services/files");
  vendorsSvc = await import("@/server/services/vendors");
  errors = await import("@/lib/errors");
  actorErrors = await import("@/lib/auth/actor");
  catalog = await import("@/lib/permissions/catalog");

  for (const role of catalog.ROLES) {
    await prisma.role.upsert({
      where: { code: role.code },
      update: { name: role.name, isActive: true },
      create: { code: role.code, name: role.name, description: role.description, isSystem: true },
    });
  }
  for (const permission of catalog.PERMISSIONS) {
    await prisma.permission.upsert({
      where: { code: permission.code },
      update: { name: permission.name, module: permission.module },
      create: { code: permission.code, name: permission.name, module: permission.module },
    });
  }
  const roleRows = await prisma.role.findMany();
  const permissionRows = await prisma.permission.findMany();
  const roleId = new Map(roleRows.map((r) => [r.code, r.id]));
  const permissionId = new Map(permissionRows.map((p) => [p.code, p.id]));
  for (const role of catalog.ROLES) {
    for (const code of catalog.ROLE_PERMISSIONS[role.code]) {
      await prisma.rolePermission.upsert({
        where: {
          roleId_permissionId: {
            roleId: roleId.get(role.code)!,
            permissionId: permissionId.get(code)!,
          },
        },
        update: {},
        create: { roleId: roleId.get(role.code)!, permissionId: permissionId.get(code)! },
      });
    }
  }

  adminUserId = await makeUser("admin", "ADMIN");
  adminActor = await actorFor(adminUserId);
  riderActor = await actorFor(await makeUser("rider", "RIDER"));
  financeActor = await actorFor(await makeUser("finance", "FINANCE"));
  const a = await makeVendor("alpha");
  vendorId = a.vendorId;
  vendorOwnerActor = a.ownerActor;
  const b = await makeVendor("beta");
  otherVendorId = b.vendorId;
  otherVendorOwnerActor = b.ownerActor;
});

describe("file upload validation", () => {
  it("sniffs real types from magic bytes", () => {
    expect(filesSvc.sniffMimeType(pdfBytes())).toBe("application/pdf");
    expect(filesSvc.sniffMimeType(jpegBytes())).toBe("image/jpeg");
    expect(filesSvc.sniffMimeType(new TextEncoder().encode("MZ executable"))).toBeNull();
  });

  it("rejects non-image/PDF bytes, empty files, and oversize files", async () => {
    await expect(
      filesSvc.uploadFile(
        adminActor,
        { purpose: "VENDOR_DOCUMENT", fileName: "evil.pdf", vendorId },
        new TextEncoder().encode("MZ not a pdf at all"),
      ),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);
    await expect(
      filesSvc.uploadFile(
        riderActor,
        { purpose: "POD_PHOTO", fileName: "empty.jpg" },
        new Uint8Array(0),
      ),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);
    const oversize = new Uint8Array(filesSvc.MAX_FILE_BYTES + 1);
    oversize.set(jpegBytes());
    await expect(
      filesSvc.uploadFile(riderActor, { purpose: "POD_PHOTO", fileName: "big.jpg" }, oversize),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);
  });

  it("rejects a PDF as delivery proof (images only)", async () => {
    await expect(
      filesSvc.uploadFile(riderActor, { purpose: "POD_PHOTO", fileName: "proof.pdf" }, pdfBytes()),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);
  });
});

describe("vendor documents on disk storage", () => {
  it("admin uploads, links, and the document carries server metadata", async () => {
    const bytes = pdfBytes();
    const asset = await filesSvc.uploadFile(
      adminActor,
      { purpose: "VENDOR_DOCUMENT", fileName: "registration.pdf", vendorId },
      bytes,
    );
    expect(asset.mimeType).toBe("application/pdf");
    expect(asset.sizeBytes).toBe(bytes.length);
    expect(asset.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(asset.storageKey).toMatch(/^vendor_document\/\d{4}\/\d{2}\/.+\.pdf$/);

    const doc = await vendorsSvc.addVendorDocument(adminActor, vendorId, {
      documentType: "REGISTRATION",
      fileName: "claimed-name.pdf",
      fileAssetId: asset.id,
    });
    expect(doc.fileAssetId).toBe(asset.id);
    expect(doc.fileName).toBe("registration.pdf"); // server copy wins
    expect(doc.sizeBytes).toBe(bytes.length);

    const listed = await vendorsSvc.listVendorDocuments(adminActor, vendorId);
    expect(listed.some((d) => d.id === doc.id && d.fileAssetId === asset.id)).toBe(true);
  });

  it("vendor owner uploads own document; another vendor is hidden (404)", async () => {
    const asset = await filesSvc.uploadFile(
      vendorOwnerActor,
      { purpose: "VENDOR_DOCUMENT", fileName: "pan.pdf", vendorId },
      pdfBytes(),
    );
    expect(asset.vendorId).toBe(vendorId);
    await expect(
      filesSvc.uploadFile(
        otherVendorOwnerActor,
        { purpose: "VENDOR_DOCUMENT", fileName: "pan.pdf", vendorId },
        pdfBytes(),
      ),
    ).rejects.toBeInstanceOf(errors.NotFoundError);
    await expect(
      filesSvc.getFileDownload(otherVendorOwnerActor, asset.id),
    ).rejects.toBeInstanceOf(errors.NotFoundError);
  });

  it("finance can neither upload nor download vendor documents", async () => {
    await expect(
      filesSvc.uploadFile(
        financeActor,
        { purpose: "VENDOR_DOCUMENT", fileName: "x.pdf", vendorId },
        pdfBytes(),
      ),
    ).rejects.toBeInstanceOf(actorErrors.AuthorizationError);
    const asset = await filesSvc.uploadFile(
      adminActor,
      { purpose: "VENDOR_DOCUMENT", fileName: "tax.pdf", vendorId },
      pdfBytes(),
    );
    await expect(filesSvc.getFileDownload(financeActor, asset.id)).rejects.toBeInstanceOf(
      actorErrors.AuthorizationError,
    );
    const own = await filesSvc.getFileDownload(vendorOwnerActor, asset.id);
    expect(own.fileName).toBe("tax.pdf");
    expect(own.mimeType).toBe("application/pdf");
    expect(new TextDecoder().decode(own.bytes)).toContain("%PDF-1.4");
  });

  it("linking another vendor's file is refused", async () => {
    const asset = await filesSvc.uploadFile(
      adminActor,
      { purpose: "VENDOR_DOCUMENT", fileName: "other.pdf", vendorId: otherVendorId },
      pdfBytes(),
    );
    await expect(
      vendorsSvc.addVendorDocument(adminActor, vendorId, {
        documentType: "OTHER",
        fileName: "other.pdf",
        fileAssetId: asset.id,
      }),
    ).rejects.toBeInstanceOf(errors.DomainValidationError);
  });
});

describe("delivery proof photos", () => {
  it("rider uploads; ops (delivery.assign) downloads; finance cannot", async () => {
    const asset = await filesSvc.uploadFile(
      riderActor,
      { purpose: "POD_PHOTO", fileName: "doorstep.jpg" },
      jpegBytes(),
    );
    expect(asset.storageKey).toMatch(/^pod_photo\//);
    const download = await filesSvc.getFileDownload(adminActor, asset.id);
    expect(download.mimeType).toBe("image/jpeg");
    expect(download.bytes.length).toBe(jpegBytes().length);
    await expect(filesSvc.getFileDownload(financeActor, asset.id)).rejects.toBeInstanceOf(
      actorErrors.AuthorizationError,
    );
    await expect(
      filesSvc.uploadFile(financeActor, { purpose: "POD_PHOTO", fileName: "x.jpg" }, jpegBytes()),
    ).rejects.toBeInstanceOf(actorErrors.AuthorizationError);
  });
});
