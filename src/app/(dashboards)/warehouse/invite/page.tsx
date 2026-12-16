import { requireActor } from "@/lib/auth/permissions";
import { listInvitations } from "@/server/services/invitations";
import { listWarehouses } from "@/server/services/warehouses";
import { PageHeader } from "@/components/ui/PageHeader";
import { InviteStaffForm } from "./InviteStaffForm";

/**
 * Warehouse Admin invite surface (user.invite). listWarehouses is
 * membership-scoped for this actor and listInvitations is scoped to
 * the actor's warehouses, so neither the form nor the pending list
 * can reach another warehouse. createInvitation re-checks the same
 * scope server-side on every submit.
 */
export default async function Page() {
  const actor = await requireActor();
  const [{ items: warehouses }, pending] = await Promise.all([
    listWarehouses(actor, { pageSize: 100 }),
    listInvitations(actor, { status: "PENDING", pageSize: 100 }),
  ]);
  const warehouseName = new Map(warehouses.map((w) => [w.id, `${w.name} (${w.code})`]));
  return (
    <div className="grid gap-5">
      <PageHeader
        eyebrow="Warehouse Admin"
        title="Invite staff"
        description="Invite Warehouse Staff into your own warehouse(s)."
      />
      <InviteStaffForm
        warehouses={warehouses.map((w) => ({ id: w.id, code: w.code, name: w.name }))}
        pending={pending.items.map((invite) => ({
          id: invite.id,
          email: invite.email,
          roleCode: invite.roleCode,
          warehouseName: invite.warehouseId
            ? (warehouseName.get(invite.warehouseId) ?? null)
            : null,
          status: invite.status,
          expiresAt: invite.expiresAt,
        }))}
      />
    </div>
  );
}
