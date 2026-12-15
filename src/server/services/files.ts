import "server-only";

import { createHash, randomUUID } from "node:crypto";

import { z } from "zod";

import { prisma } from "@/lib/db/prisma";
import { AuthorizationError, type ActorContext } from "@/lib/auth/actor";
import { VENDOR_MANAGER_ROLES } from "@/lib/bookings/domain";
import { DomainValidationError, NotFoundError } from "@/lib/errors";
import { getStorage } from "@/lib/storage";
import { auditAccessDenied, parse } from "@/server/services/scoping";

/**
 * Uploaded files (server disk; see lib/storage). Bytes go to
 * FILE_STORAGE_DIR; the FileAsset row is the access and integrity
 * record. Viewing streams through the download route only after
 * the permission checks below — files are never public.
 */

export const FILE_PURPOSES = [
  "VENDOR_DOCUMENT",
  "POD_PHOTO",
  "POD_SIGNATURE",
  "INCIDENT_EVIDENCE",
] as const;
export type FilePurpose = (typeof FILE_PURPOSES)[number];

export const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB

const IMAGE_MIMES = ["image/jpeg", "image/png", "image/webp"] as const;
const ALLOWED_MIMES: Record<FilePurpose, readonly string[]> = {
  VENDOR_DOCUMENT: [...IMAGE_MIMES, "application/pdf"],
  POD_PHOTO: IMAGE_MIMES,
  POD_SIGNATURE: IMAGE_MIMES,
  INCIDENT_EVIDENCE: [...IMAGE_MIMES, "application/pdf"],
};

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

/** Sniff the real type from magic bytes — the declared MIME type
 *  and file name are never trusted. Returns null when unknown. */
export function sniffMimeType(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46
  ) {
    return "application/pdf";
  }
  return null;
}

export interface FileAssetView {
  id: string;
  purpose: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  storageKey: string;
  vendorId: string | null;
  createdAt: string;
}

const uploadSchema = z.object({
  purpose: z.enum(FILE_PURPOSES),
  fileName: z.string().trim().min(1).max(240),
  vendorId: z.string().uuid().optional().nullable(),
});
export type UploadFileInput = z.infer<typeof uploadSchema>;

async function requireUploadPermission(
  actor: ActorContext,
  purpose: FilePurpose,
  vendorId: string | null,
): Promise<void> {
  switch (purpose) {
    case "VENDOR_DOCUMENT": {
      if (!vendorId) {
        throw new DomainValidationError("vendorId is required for a vendor document upload");
      }
      if (actor.permissions.has("vendor.manage")) return;
      if (
        actor.vendorId === vendorId &&
        actor.vendorRole &&
        VENDOR_MANAGER_ROLES.includes(actor.vendorRole)
      ) {
        return;
      }
      await auditAccessDenied(actor, "FileAsset", {
        entityId: vendorId,
        reason: "vendor_document_upload_denied",
      });
      if (actor.vendorId && actor.vendorId !== vendorId) {
        throw new NotFoundError("Vendor not found");
      }
      throw new AuthorizationError(
        "Vendor document upload requires vendor.manage or the vendor's OWNER/MANAGER role",
      );
    }
    case "POD_PHOTO":
    case "POD_SIGNATURE": {
      if (actor.permissions.has("delivery.confirm")) return;
      await auditAccessDenied(actor, "FileAsset", { reason: "pod_upload_denied" });
      throw new AuthorizationError("Delivery proof upload requires delivery.confirm");
    }
    case "INCIDENT_EVIDENCE": {
      if (actor.permissions.has("incident.report")) return;
      await auditAccessDenied(actor, "FileAsset", { reason: "incident_evidence_upload_denied" });
      throw new AuthorizationError("Incident evidence upload requires incident.report");
    }
  }
}

export async function uploadFile(
  actor: ActorContext,
  input: UploadFileInput,
  bytes: Uint8Array,
): Promise<FileAssetView> {
  const data = parse(uploadSchema, input);
  const vendorId = data.vendorId ?? null;
  await requireUploadPermission(actor, data.purpose, vendorId);

  if (bytes.length === 0) throw new DomainValidationError("The uploaded file is empty");
  if (bytes.length > MAX_FILE_BYTES) {
    throw new DomainValidationError(
      `File is too large — maximum ${Math.floor(MAX_FILE_BYTES / (1024 * 1024))} MB`,
    );
  }
  const mimeType = sniffMimeType(bytes);
  if (!mimeType || !ALLOWED_MIMES[data.purpose].includes(mimeType)) {
    throw new DomainValidationError(
      data.purpose === "POD_PHOTO" || data.purpose === "POD_SIGNATURE"
        ? "Delivery proof must be a JPEG, PNG or WebP image"
        : "File must be a JPEG, PNG, WebP image or a PDF",
    );
  }
  if (vendorId) {
    const vendor = await prisma.vendor.findUnique({ where: { id: vendorId }, select: { id: true } });
    if (!vendor) throw new NotFoundError("Vendor not found");
  }

  const now = new Date();
  const storageKey =
    `${data.purpose.toLowerCase()}/${now.getUTCFullYear()}/` +
    `${String(now.getUTCMonth() + 1).padStart(2, "0")}/${randomUUID()}.${EXTENSIONS[mimeType]}`;
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  await getStorage().put(storageKey, bytes, mimeType);

  const asset = await prisma.fileAsset.create({
    data: {
      purpose: data.purpose,
      storageKey,
      fileName: data.fileName,
      mimeType,
      sizeBytes: bytes.length,
      sha256,
      vendorId,
      uploadedById: actor.userId,
    },
  });
  await prisma.auditLog.create({
    data: {
      actorId: actor.userId,
      actorRole: actor.primaryRole,
      action: "file.upload",
      entityType: "FileAsset",
      entityId: asset.id,
      after: { purpose: asset.purpose, sizeBytes: asset.sizeBytes, vendorId },
    },
  });
  return {
    id: asset.id,
    purpose: asset.purpose,
    fileName: asset.fileName,
    mimeType: asset.mimeType,
    sizeBytes: asset.sizeBytes,
    sha256: asset.sha256,
    storageKey: asset.storageKey,
    vendorId: asset.vendorId,
    createdAt: asset.createdAt.toISOString(),
  };
}

function canDownload(
  actor: ActorContext,
  asset: { purpose: string; vendorId: string | null; uploadedById: string },
): boolean {
  if (asset.uploadedById === actor.userId) return true;
  switch (asset.purpose) {
    case "VENDOR_DOCUMENT":
      // Verification documents (PAN/VAT, ID proof) are for the
      // reviewers only — vendor.read_all (held by Finance) reads
      // vendor organisations, not their identity documents.
      if (actor.permissions.has("vendor.approve")) return true;
      return actor.vendorId !== null && actor.vendorId === asset.vendorId;
    case "POD_PHOTO":
    case "POD_SIGNATURE":
      return actor.permissions.has("delivery.assign");
    case "INCIDENT_EVIDENCE":
      return actor.permissions.has("incident.manage");
    default:
      return false;
  }
}

/** Read a file's bytes after the permission check. The download
 *  route streams them; nothing is served without this check. */
export async function getFileDownload(
  actor: ActorContext,
  fileAssetId: string,
): Promise<{ bytes: Uint8Array; fileName: string; mimeType: string }> {
  const asset = await prisma.fileAsset.findUnique({ where: { id: fileAssetId } });
  if (!asset) throw new NotFoundError("File not found");
  if (!canDownload(actor, asset)) {
    await auditAccessDenied(actor, "FileAsset", {
      entityId: asset.id,
      reason: "file_download_denied",
    });
    // Cross-vendor access is hidden as 404, like bookings.
    if (actor.vendorId && asset.vendorId && actor.vendorId !== asset.vendorId) {
      throw new NotFoundError("File not found");
    }
    throw new AuthorizationError("You do not have access to this file");
  }
  const bytes = await getStorage().get(asset.storageKey);
  if (!bytes) throw new NotFoundError("File not found");
  await prisma.auditLog.create({
    data: {
      actorId: actor.userId,
      actorRole: actor.primaryRole,
      action: "file.download",
      entityType: "FileAsset",
      entityId: asset.id,
      after: { purpose: asset.purpose },
    },
  });
  return { bytes, fileName: asset.fileName, mimeType: asset.mimeType };
}
