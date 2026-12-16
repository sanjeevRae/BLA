import Link from "next/link";

import { requireActor } from "@/lib/auth/permissions";
import { getSupportConsole } from "@/server/services/support-home";
import { SupportHomeView } from "@/components/support-home/SupportHomeView";

/**
 * Support home (V3 Step 8): a thin wrapper over the Step 8 read
 * model (`getSupportConsole`) and the presentational
 * SupportHomeView — the vendor page pattern. The model is gated on
 * support.ticket.manage inside getSupportHome; every figure the
 * view renders comes from the model's field-mapped composition.
 */
export default async function Page() {
  const actor = await requireActor();
  const data = await getSupportConsole(actor);
  return (
    <div className="grid gap-5">
      <SupportHomeView data={data} />
      <nav aria-label="Support lookups" className="flex flex-wrap gap-2">
        <Link href="/support/bookings" className="inline-flex min-h-[36px] items-center rounded-lg border border-border bg-card px-3 py-1.5 text-[12px] font-semibold text-ink shadow-card transition-colors hover:bg-surface-2">Bookings (read-only) →</Link>
        <Link href="/support/transfers" className="inline-flex min-h-[36px] items-center rounded-lg border border-border bg-card px-3 py-1.5 text-[12px] font-semibold text-ink shadow-card transition-colors hover:bg-surface-2">Transfers (read-only) →</Link>
        <Link href="/support/vendors" className="inline-flex min-h-[36px] items-center rounded-lg border border-border bg-card px-3 py-1.5 text-[12px] font-semibold text-ink shadow-card transition-colors hover:bg-surface-2">Vendors (read-only) →</Link>
      </nav>
    </div>
  );
}
