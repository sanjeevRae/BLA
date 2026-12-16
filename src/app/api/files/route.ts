import { NextResponse, type NextRequest } from "next/server";

import { getActorContext, requireAccessGranted } from "@/lib/auth/permissions";
import { MAX_FILE_BYTES, uploadFileFromStream, type UploadFileInput } from "@/server/services/files";
import { apiErrorResponse, unauthenticatedResponse } from "@/server/api-errors";

/**
 * POST /api/files — upload one file (multipart form: file, purpose,
 * vendorId for vendor documents) to private disk storage. Returns
 * the FileAsset record; bytes are streamed back only through the
 * permission-checked download route, never public.
 */
export async function POST(request: NextRequest) {
  const actor = await getActorContext();
  if (!actor) return unauthenticatedResponse();
  try {
    requireAccessGranted(actor);
    // Reject oversize bodies from the header, before formData()
    // buffers the whole upload into memory. The small allowance
    // covers multipart framing around a file at the exact limit;
    // the service still enforces MAX_FILE_BYTES on the file itself.
    const contentLength = Number(request.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_FILE_BYTES + 64 * 1024) {
      return NextResponse.json(
        {
          error: {
            code: "PAYLOAD_TOO_LARGE",
            message: `File is too large — maximum ${Math.floor(MAX_FILE_BYTES / (1024 * 1024))} MB`,
          },
        },
        { status: 413 },
      );
    }
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json(
        { error: { code: "VALIDATION", message: "A file is required" } },
        { status: 400 },
      );
    }
    // Stream the file part: uploadFileFromStream checks permission
    // before consuming the body and aborts past MAX_FILE_BYTES
    // instead of buffering the whole upload via arrayBuffer().
    const result = await uploadFileFromStream(
      actor,
      {
        purpose: String(form.get("purpose") ?? "") as UploadFileInput["purpose"],
        fileName: file.name,
        vendorId: String(form.get("vendorId") ?? "") || null,
      },
      file.stream(),
    );
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    const response = apiErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
