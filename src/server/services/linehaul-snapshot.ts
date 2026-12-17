import { cache } from "react";
import type { ActorContext } from "@/lib/auth/actor";
import { getMyActiveTrip } from "@/server/services/trips";
import { getTransfer } from "@/server/services/transfers";

// The action forms and the overview need the same server-authorized reads.
// React shares the promise only within one render for this actor. Never
// memoize mutations or put the raw manifest into the dashboard TTL cache.
export const linehaulSnapshot = cache(async (actor: ActorContext) => {
  const trip = await getMyActiveTrip(actor);
  const transfer = trip
    ? await getTransfer(actor, trip.transferId).catch(() => null)
    : null;
  return { trip, transfer };
});
