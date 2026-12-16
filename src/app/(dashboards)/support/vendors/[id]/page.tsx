import { requireActor } from "@/lib/auth/permissions";
import { VendorDetailPage } from "@/components/vendors/pages";

/** Support vendor detail (vendor.read_all). Manage/approve controls
 *  in the shared component are permission-gated and Support holds
 *  neither, so this renders read-only. */
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const actor = await requireActor();
  const { id } = await params;
  return <VendorDetailPage actor={actor} basePath="/support" vendorId={id} />;
}
