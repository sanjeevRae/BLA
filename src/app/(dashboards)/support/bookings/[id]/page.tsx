import { requireActor } from "@/lib/auth/permissions";
import { BookingDetailPage } from "@/components/bookings/pages";

/**
 * Support booking detail: read-only for booking fields, with the two
 * support actions that are separately permissioned — package hold
 * (package.hold) and sharing the recipient tracking link. The
 * delivery code itself is never shown here.
 */
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const actor = await requireActor();
  const { id } = await params;
  return (
    <BookingDetailPage
      actor={actor}
      basePath="/support"
      orderId={id}
      publicBaseUrl={process.env.AUTH_URL ?? ""}
      readOnly
    />
  );
}
