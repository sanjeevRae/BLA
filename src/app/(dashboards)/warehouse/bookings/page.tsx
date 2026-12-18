import { requireActor } from "@/lib/auth/permissions";
import { BookingsListPage } from "@/components/bookings/pages";

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; search?: string; approvalStatus?: string; status?: string }>;
}) {
  const actor = await requireActor();
  const params = await searchParams;
  return (
    <BookingsListPage
      actor={actor}
      basePath="/warehouse"
      page={Number(params.page ?? 1) || 1}
      search={params.search}
      status={params.status}
      approvalStatus={params.approvalStatus}
      title="Routed bookings"
    />
  );
}
