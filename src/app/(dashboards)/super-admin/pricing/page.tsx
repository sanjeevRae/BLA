import { requireActor } from "@/lib/auth/permissions";
import { hasPermission } from "@/lib/auth/actor";
import { listPricingAdmin } from "@/server/services/pricing";
import { PricingAdmin } from "@/components/pricing/PricingAdmin";
import { PageHeader } from "@/components/ui/PageHeader";

/** Pricing & service areas (pricing.manage / service_area.manage). */
export default async function Page() {
  const actor = await requireActor();
  const { rules, areas } = await listPricingAdmin(actor);
  return (
    <div className="grid gap-5">
      <PageHeader
        eyebrow="Administration"
        title="Pricing & service areas"
        description="Edit existing tariffs and service-area routing. Changes apply to new bookings only."
      />
      <PricingAdmin
        rules={rules}
        areas={areas}
        canManageAreas={hasPermission(actor, "service_area.manage")}
      />
    </div>
  );
}
