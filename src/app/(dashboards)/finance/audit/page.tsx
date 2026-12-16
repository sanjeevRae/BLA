import { requireActor } from "@/lib/auth/permissions";
import { AuditPage } from "@/components/admin-identity/pages";

/**
 * Finance audit surface (audit.read). Finance's audit.read grant is
 * intentional company-wide finance oversight: the audit service
 * treats FINANCE as a global audit reader (like Admin/Super Admin),
 * because finance entries are mostly not warehouse-tagged and
 * Finance holds no warehouse memberships to scope by. Warehouse
 * Admin readers remain warehouse-scoped.
 */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{
    actor?: string;
    action?: string;
    entityType?: string;
    outcome?: string;
    from?: string;
    to?: string;
    page?: string;
  }>;
}) {
  const actor = await requireActor();
  const query = await searchParams;
  return (
    <div className="grid gap-4">
      <p className="rounded-2xl border border-border bg-card px-5 py-4 text-[13px] leading-relaxed text-ink-2 shadow-card">
        Finance audit access is company-wide: this is the full audit log, not limited to
        assigned warehouses. Use the filters to narrow by actor, action or entity.
      </p>
      <AuditPage actor={actor} basePath="/finance" query={query} />
    </div>
  );
}
