import { requireActor } from "@/lib/auth/permissions";
import { BookingsListPage } from "@/components/bookings/pages";

/** Support booking reads (booking.read_all), read-only. */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; search?: string; status?: string; approvalStatus?: string }>;
}) {
  const actor = await requireActor();
  const params = await searchParams;
  return (
    <BookingsListPage
      actor={actor}
      basePath="/support"
      page={Number(params.page ?? 1) || 1}
      search={params.search}
      status={params.status}
      approvalStatus={params.approvalStatus}
      title="Bookings (read-only)"
    />
  );
}
