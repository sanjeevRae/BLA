import { listWarehouseDirectory } from "@/server/services/warehouses";
import { vendorAdminWarehouses } from "@/lib/bookings/scope";
import { requireActor } from "@/lib/auth/permissions";
import Link from "next/link";

import { SectionCard } from "@/components/warehouses/ui";
import { VendorForm } from "@/components/vendors/forms";

export default async function Page() {
  const actor = await requireActor();
  const localAdmin = !actor.permissions.has("vendor.manage");
  const directory = await listWarehouseDirectory();
  const warehouses = localAdmin ? directory.filter(w => vendorAdminWarehouses(actor).includes(w.id)) : directory;
  return (
    <div className="grid gap-5">
      <div>
        <Link href="/super-admin/vendors" className="text-[12px] font-semibold text-brand">
          ← All vendors
        </Link>
        <h1 className="mt-1 text-[20px] font-bold text-ink">New vendor</h1>
        <p className="text-[13px] text-faint">
          New vendors start as PENDING VERIFICATION; invite their first user from the vendor page.
        </p>
      </div>
      <SectionCard title="Vendor profile">
        <VendorForm warehouses={warehouses} localAdmin={localAdmin} basePath="/super-admin" />
      </SectionCard>
    </div>
  );
}
