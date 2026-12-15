/**
 * Client helpers for private file storage (server disk).
 * Uploads go through POST /api/files; viewing streams from
 * GET /api/files/[id]/download after the server's permission
 * check and opens the result in a new tab.
 */

export interface UploadedFile {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  storageKey: string;
}

export async function uploadFileClient(
  purpose: "VENDOR_DOCUMENT" | "POD_PHOTO" | "POD_SIGNATURE" | "INCIDENT_EVIDENCE",
  file: File,
  vendorId?: string,
): Promise<{ success: true; data: UploadedFile } | { success: false; error: string }> {
  const form = new FormData();
  form.set("file", file);
  form.set("purpose", purpose);
  if (vendorId) form.set("vendorId", vendorId);
  try {
    const response = await fetch("/api/files", { method: "POST", body: form });
    const body = (await response.json().catch(() => null)) as
      | UploadedFile
      | { error?: { message?: string } }
      | null;
    if (!response.ok || !body || !("id" in body)) {
      const message =
        body && "error" in body ? body.error?.message : undefined;
      return { success: false, error: message ?? "Upload failed — please retry" };
    }
    return { success: true, data: body };
  } catch {
    return { success: false, error: "Upload failed — check your connection and retry" };
  }
}

/** Open a private file in a new tab. The server checks permission
 *  before streaming a single byte. Returns an error message, or
 *  null on success. */
export async function openFileClient(fileAssetId: string): Promise<string | null> {
  try {
    const response = await fetch(`/api/files/${fileAssetId}/download`);
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as
        | { error?: { message?: string } }
        | null;
      return body?.error?.message ?? "Could not open the file — please retry";
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    window.open(url, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return null;
  } catch {
    return "Could not open the file — check your connection and retry";
  }
}
