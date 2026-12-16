import { requireActor } from "@/lib/auth/permissions";
import { VendorsListPage } from "@/components/vendors/pages";

/** Support vendor reads (vendor.read_all), read-only. */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ page?: string; search?: string; status?: string }>;
}) {
  const actor = await requireActor();
  const params = await searchParams;
  return (
    <VendorsListPage
      actor={actor}
      basePath="/support"
      page={Number(params.page ?? 1) || 1}
      search={params.search}
      status={params.status}
    />
  );
}
