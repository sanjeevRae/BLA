import { requireActor } from "@/lib/auth/permissions";
import { hasPermission } from "@/lib/auth/actor";
import { RouteRatesForm } from "@/components/pricing/RouteRatesForm";
import { listPricingAdmin, listShippingServices } from "@/server/services/pricing";
import { PricingAdmin } from "@/components/pricing/PricingAdmin";
import { PageHeader } from "@/components/ui/PageHeader";

/** Pricing & service areas (pricing.manage / service_area.manage). */
export default async function Page() {
  const actor = await requireActor();
  const [{ rules, areas }, services] = await Promise.all([listPricingAdmin(actor), listShippingServices()]);
  return (
    <div className="grid gap-5">
      <PageHeader
        eyebrow="Administration"
        title="Pricing & service areas"
        description="Rates apply to new bookings. Set each direction separately."
      />
      <RouteRatesForm areas={areas.filter(a => a.isActive)} services={services} />
      <PricingAdmin
        rules={rules}
        areas={areas}
        canManageAreas={hasPermission(actor, "service_area.manage")}
      />
    </div>
  );
}
