import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { Readable } from "node:stream";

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
  return storeUpload(actor, data, vendorId, bytes);
}

/**
 * Consume an upload body chunk by chunk, counting bytes as they
 * arrive and ABORTING the moment the total passes MAX_FILE_BYTES —
 * the rest of the body is never read into memory. This is the
 * enforcement that matters for a chunked / no-Content-Length
 * request: a client streaming 1 GB is cut off at 10 MB instead of
 * being buffered whole (formData()/arrayBuffer()) and only then
 * rejected. The collected bytes are still needed whole afterwards
 * (magic-byte sniff, sha256, storage put), but they are bounded by
 * the cap by construction. Accepts a web ReadableStream (request
 * body / File.stream()) or any async iterable of chunks.
 */
export async function collectUploadBytes(
  body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
  maxBytes: number = MAX_FILE_BYTES,
): Promise<Uint8Array> {
  const tooLarge = () =>
    new DomainValidationError(
      `File is too large — maximum ${Math.floor(maxBytes / (1024 * 1024))} MB`,
    );
  const chunks: Uint8Array[] = [];
  let total = 0;
  const take = (chunk: Uint8Array): boolean => {
    total += chunk.byteLength;
    if (total > maxBytes) return false;
    chunks.push(chunk);
    return true;
  };

  if (typeof (body as ReadableStream<Uint8Array>).getReader === "function") {
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && !take(value)) {
          // Cancel upstream so the client stops sending / the
          // socket is not drained into memory.
          await reader.cancel().catch(() => undefined);
          throw tooLarge();
        }
      }
    } finally {
      reader.releaseLock();
    }
  } else {
    for await (const chunk of body as AsyncIterable<Uint8Array>) {
      if (!take(chunk)) throw tooLarge();
    }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Streaming upload: permission is checked BEFORE the body is
 * consumed, then bytes are collected under the streaming cap
 * above. The upload route should pass the file part's stream
 * (file.stream()) here instead of arrayBuffer()-buffering it.
 */
export async function uploadFileFromStream(
  actor: ActorContext,
  input: UploadFileInput,
  body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
): Promise<FileAssetView> {
  const data = parse(uploadSchema, input);
  const vendorId = data.vendorId ?? null;
  await requireUploadPermission(actor, data.purpose, vendorId);
  const bytes = await collectUploadBytes(body);
  return storeUpload(actor, data, vendorId, bytes);
}

async function storeUpload(
  actor: ActorContext,
  data: z.infer<typeof uploadSchema>,
  vendorId: string | null,
  bytes: Uint8Array,
): Promise<FileAssetView> {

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

async function authorizeDownload(actor: ActorContext, fileAssetId: string) {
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
  return asset;
}

async function auditDownload(
  actor: ActorContext,
  asset: { id: string; purpose: string },
): Promise<void> {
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
}

/** Read a file's bytes after the permission check. Nothing is
 *  served without this check. Prefer getFileDownloadStream in the
 *  route — this buffered form remains for callers/tests that need
 *  the bytes whole. */
export async function getFileDownload(
  actor: ActorContext,
  fileAssetId: string,
): Promise<{ bytes: Uint8Array; fileName: string; mimeType: string }> {
  const asset = await authorizeDownload(actor, fileAssetId);
  const bytes = await getStorage().get(asset.storageKey);
  if (!bytes) throw new NotFoundError("File not found");
  await auditDownload(actor, asset);
  return { bytes, fileName: asset.fileName, mimeType: asset.mimeType };
}

/**
 * Resolve a storage key inside FILE_STORAGE_DIR, refusing anything
 * that would escape it. Mirrors DiskStorage.pathFor in
 * src/lib/storage (which exposes no streaming read); keep the two
 * in step, or add a getStream() there and delete this.
 */
function diskPathFor(storageKey: string): string {
  const baseDir = resolve(
    process.env.FILE_STORAGE_DIR?.trim() || join(process.cwd(), "storage", "files"),
  );
  const path = resolve(join(baseDir, storageKey));
  if (path !== baseDir && !path.startsWith(baseDir + sep)) {
    throw new Error(`Invalid storage key: ${storageKey}`);
  }
  return path;
}

/**
 * Streaming download after the permission check: bytes flow from
 * disk to the response in chunks — the file is never buffered
 * whole, and the route no longer needs Buffer.from(bytes) (a
 * second full copy) on top of a readFile buffer. Existence is
 * stat-checked before the audit row so a missing file still 404s
 * exactly like the buffered path. The memory driver (tests only)
 * serves chunked views over its stored bytes, no copy.
 */
export async function getFileDownloadStream(
  actor: ActorContext,
  fileAssetId: string,
): Promise<{
  stream: ReadableStream<Uint8Array>;
  sizeBytes: number;
  fileName: string;
  mimeType: string;
}> {
  const asset = await authorizeDownload(actor, fileAssetId);

  if (process.env.FILE_STORAGE_DRIVER === "memory") {
    const bytes = await getStorage().get(asset.storageKey);
    if (!bytes) throw new NotFoundError("File not found");
    await auditDownload(actor, asset);
    const CHUNK = 64 * 1024;
    let offset = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.byteLength) {
          controller.close();
          return;
        }
        const end = Math.min(offset + CHUNK, bytes.byteLength);
        controller.enqueue(bytes.subarray(offset, end));
        offset = end;
      },
    });
    return { stream, sizeBytes: bytes.byteLength, fileName: asset.fileName, mimeType: asset.mimeType };
  }

  const path = diskPathFor(asset.storageKey);
  let sizeBytes: number;
  try {
    sizeBytes = (await stat(path)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new NotFoundError("File not found");
    }
    throw error;
  }
  await auditDownload(actor, asset);
  const stream = Readable.toWeb(
    createReadStream(path, { highWaterMark: 64 * 1024 }),
  ) as ReadableStream<Uint8Array>;
  return { stream, sizeBytes, fileName: asset.fileName, mimeType: asset.mimeType };
}
