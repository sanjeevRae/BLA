import { NextResponse } from "next/server";

import { getActorContext, requireAccessGranted } from "@/lib/auth/permissions";
import { getLiveOperationDetail } from "@/server/services/live-operations";
import { apiErrorResponse, unauthenticatedResponse } from "@/server/api-errors";

/** GET /api/live-operations/[trackingSessionId] — one session's live
 *  item plus a page of its packages (packageLimit/packageOffset
 *  query params; tracking ids + statuses only, no recipient data
 *  or per-package COD). Page size is clamped in the service
 *  (default 100, max 500). Out-of-scope sessions are audited and
 *  refused inside the service. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ trackingSessionId: string }> },
) {
  const actor = await getActorContext();
  if (!actor) return unauthenticatedResponse();
  const { trackingSessionId } = await params;
  try {
    requireAccessGranted(actor);
    const search = new URL(request.url).searchParams;
    const packageLimit = Number(search.get("packageLimit"));
    const packageOffset = Number(search.get("packageOffset"));
    return NextResponse.json(
      await getLiveOperationDetail(actor, trackingSessionId, {
        packageLimit: Number.isFinite(packageLimit) && packageLimit > 0 ? packageLimit : undefined,
        packageOffset: Number.isFinite(packageOffset) && packageOffset > 0 ? packageOffset : undefined,
      }),
    );
  } catch (error) {
    const response = apiErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
