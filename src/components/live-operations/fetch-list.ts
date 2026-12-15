import type { LiveOperationsListResponse } from "@/components/live-operations/types";

/**
 * Live-operations list fetch with a hard timeout and ONE retry.
 * The DB is far from the app server, so a single slow/failed round
 * trip previously surfaced immediately as "refresh failed". A 15s
 * abort also stops a hung request from overlapping the next poll.
 */
export async function fetchLiveOperationsList(
  query: string,
): Promise<{ ok: true; body: LiveOperationsListResponse } | { ok: false }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`/api/live-operations${query ? `?${query}` : ""}`, {
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { ok: true, body: (await res.json()) as LiveOperationsListResponse };
    } catch {
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      }
    }
  }
  return { ok: false };
}
