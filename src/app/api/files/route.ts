import { NextResponse, type NextRequest } from "next/server";

import { getActorContext, requireAccessGranted } from "@/lib/auth/permissions";
import { uploadFile, type UploadFileInput } from "@/server/services/files";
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
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json(
        { error: { code: "VALIDATION", message: "A file is required" } },
        { status: 400 },
      );
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const result = await uploadFile(
      actor,
      {
        purpose: String(form.get("purpose") ?? "") as UploadFileInput["purpose"],
        fileName: file.name,
        vendorId: String(form.get("vendorId") ?? "") || null,
      },
      bytes,
    );
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    const response = apiErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
