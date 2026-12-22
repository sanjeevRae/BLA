"use server";

import { BookingUnavailable, submitBookingRequest } from "@/server/booking-request";
import { revalidatePath } from "next/cache";

import {
  AuthorizationError,
  getActorContext,
  requireAccessGranted,
  type ActorContext,
} from "@/lib/auth/permissions";
import { ConflictError, DomainValidationError, NotFoundError } from "@/lib/errors";
import {
  approveBooking,
  cancelBooking,
  createBooking,
  estimateBooking,
  type EstimateInput,
  findCounterVendors,
  createBulkBookings,
  rejectBooking,
  updateBooking,
  type CreateBookingInput,
  type CreateBulkBookingsInput,
  type UpdateBookingInput,
} from "@/server/services/bookings";
import {
  placePackageHold,
  releasePackageHold,
} from "@/server/services/packages";
import type { ActionResult } from "@/server/actions/warehouses";

/** Server Actions for bookings — same contract as the other modules
 *  (session actor, P2-3 mustChangePassword gate, service-side
 *  permission + scope checks). */

async function withActor<T>(fn: (actor: ActorContext) => Promise<T>): Promise<ActionResult<T>> {
  const actor = await getActorContext();
  if (!actor) return { success: false, error: "Authentication required" };
  try {
    requireAccessGranted(actor); // P2-3 gate
    return { success: true, data: await fn(actor) };
  } catch (error) {
    if (
      error instanceof AuthorizationError ||
      error instanceof NotFoundError ||
      error instanceof ConflictError ||
      error instanceof DomainValidationError
    ) {
      return { success: false, error: error.message };
    }
    throw error;
  }
}

function revalidateBookingPaths(orderId?: string): void {
  for (const root of ["/warehouse", "/staff"]) {
    revalidatePath(`${root}/bookings`);
    if (orderId) revalidatePath(`${root}/bookings/${orderId}`);
  }
  revalidatePath("/admin/bookings");
  revalidatePath("/super-admin/bookings");
  revalidatePath("/vendor");
  revalidatePath("/vendor/bookings");
  revalidatePath("/warehouse");
  revalidatePath("/staff");
  revalidatePath("/customer");
  if (orderId) {
    revalidatePath(`/admin/bookings/${orderId}`);
    revalidatePath(`/super-admin/bookings/${orderId}`);
    revalidatePath(`/vendor/bookings/${orderId}`);
  }
}

export async function findCounterVendorsAction(search: string) {
  return withActor(actor => findCounterVendors(actor, search));
}

// Confirm the open draft still belongs to this authenticated session's user.
// The write always repeats full permission and warehouse checks.
export async function canResumeBookingAction(userId: string) {
  const actor = await getActorContext();
  if (!actor || actor.userId !== userId) return false;
  try {
    requireAccessGranted(actor);
    return true;
  } catch (error) {
    if (error instanceof AuthorizationError) return false;
    throw error;
  }
}

export async function estimateBookingAction(input: EstimateInput) {
  return withActor(actor => estimateBooking(actor, input));
}

async function submit<T>(fn: (actor: ActorContext) => Promise<T>): Promise<ActionResult<T>> {
  try {
    const result = await submitBookingRequest(() => withActor(fn));
    if (result.success) {
      // Invalidation cannot undo an already committed booking.
      try { revalidateBookingPaths(); }
      catch { console.warn("Booking saved but list refresh failed"); }
    }
    return result;
  } catch (error) {
    if (error instanceof BookingUnavailable) return { success: false, error: error.message };
    throw error;
  }
}

export async function createBookingAction(input: CreateBookingInput) {
  return submit(async actor => {
    const { id } = await createBooking(actor, input);
    return { id };
  });
}

/** Phase 7 bulk booking: one submission creates 1–50 bookings
 *  all-or-nothing (see createBulkBookings). Errors — including the
 *  "Row N: …" row context — surface verbatim so the form can show
 *  exactly which row failed; entered values stay in the form. */
export async function createBulkBookingsAction(input: CreateBulkBookingsInput) {
  return submit(actor => createBulkBookings(actor, input));
}

export async function approveBookingAction(orderId: string, note?: string | null) {
  const result = await withActor((actor) => approveBooking(actor, orderId, note));
  if (result.success) revalidateBookingPaths(orderId);
  return result;
}

export async function rejectBookingAction(orderId: string, reason: string) {
  const result = await withActor((actor) => rejectBooking(actor, orderId, reason));
  if (result.success) revalidateBookingPaths(orderId);
  return result;
}

export async function cancelBookingAction(orderId: string, reason: string) {
  const result = await withActor((actor) => cancelBooking(actor, orderId, reason));
  if (result.success) revalidateBookingPaths(orderId);
  return result;
}

export async function updateBookingAction(orderId: string, input: UpdateBookingInput) {
  const result = await withActor((actor) => updateBooking(actor, orderId, input));
  if (result.success) revalidateBookingPaths(orderId);
  return result;
}

/** Place / release a package hold (package.hold). The service enforces
 *  scope and lifecycle state; the reason is required and audit-logged. */
export async function placePackageHoldAction(
  orderId: string,
  packageId: string,
  reason: string,
) {
  const result = await withActor((actor) => placePackageHold(actor, packageId, reason));
  if (result.success) {
    revalidateBookingPaths(orderId);
    revalidatePath(`/warehouse/bookings/${orderId}`);
    revalidatePath(`/support/bookings/${orderId}`);
  }
  return result;
}

export async function releasePackageHoldAction(
  orderId: string,
  packageId: string,
  reason: string,
) {
  const result = await withActor((actor) => releasePackageHold(actor, packageId, reason));
  if (result.success) {
    revalidateBookingPaths(orderId);
    revalidatePath(`/warehouse/bookings/${orderId}`);
    revalidatePath(`/support/bookings/${orderId}`);
  }
  return result;
}
