import Link from "next/link";

import { requireActor } from "@/lib/auth/permissions";
import { hasPermission } from "@/lib/auth/actor";
import { getFinanceConsole } from "@/server/services/finance-home";
import { FinanceHomeView } from "@/components/finance-home/FinanceHomeView";

/**
 * Finance home (V3 Step 8): a thin wrapper over the Step 8 read
 * model (`getFinanceConsole`) and the presentational
 * FinanceHomeView. The model enforces the finance.read gate; every
 * figure the view renders is composed inside it from the finance
 * services.
 */
export default async function Page() {
  const actor = await requireActor();
  const data = await getFinanceConsole(actor);
  return (
    <div className="grid gap-5">
      <FinanceHomeView data={data} />
      {hasPermission(actor, "audit.read") ? (
        <div>
          <Link href="/finance/audit" className="inline-flex min-h-[36px] items-center rounded-lg border border-border bg-card px-3 py-1.5 text-[12px] font-semibold text-ink shadow-card transition-colors hover:bg-surface-2">
            Audit logs →
          </Link>
        </div>
      ) : null}
    </div>
  );
}
