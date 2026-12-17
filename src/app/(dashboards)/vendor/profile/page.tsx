import { requireActor } from "@/lib/auth/permissions";
import { VendorDetailPage } from "@/components/vendors/pages";

export default async function Page() {
  const actor = await requireActor();
  if (!actor.vendorId) {
    return (
      <div className="rounded-lg border border-line bg-surface p-5 text-[13px] text-ink">
        Ask an admin to link you to your vendor account.
      </div>
    );
  }
  return <VendorDetailPage actor={actor} basePath="/vendor" vendorId={actor.vendorId} />;
}
