import { NextResponse, type NextRequest } from "next/server";

import { getActorContext, requireAccessGranted } from "@/lib/auth/permissions";
import { getFileDownload } from "@/server/services/files";
import { apiErrorResponse, unauthenticatedResponse } from "@/server/api-errors";

/**
 * GET /api/files/[id]/download — stream a private file from the
 * server disk after the permission check. Files are never served
 * as static assets and never public.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getActorContext();
  if (!actor) return unauthenticatedResponse();
  try {
    requireAccessGranted(actor);
    const { id } = await params;
    const file = await getFileDownload(actor, id);
    return new NextResponse(Buffer.from(file.bytes), {
      headers: {
        "Content-Type": file.mimeType,
        "Content-Length": String(file.bytes.length),
        // PDFs download as attachments (a stored PDF must never
        // render in the app origin); images stay inline for proof
        // viewing.
        "Content-Disposition": `${file.mimeType === "application/pdf" ? "attachment" : "inline"}; filename="${file.fileName.replace(/"/g, "")}"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    const response = apiErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
