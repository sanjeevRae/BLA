import type { ActorContext } from "@/lib/auth/actor";

export function vendorAdminWarehouses(actor: ActorContext) {
  if (!actor.roles.includes("WAREHOUSE_ADMIN") || !actor.permissions.has("user.invite")) return [];
  return actor.membershipRoles.filter(m => m.roleCode === "WAREHOUSE_ADMIN").map(m => m.warehouseId);
}

export function counterWarehouses(actor: ActorContext) {
  if (!actor.permissions.has("booking.read_warehouse") || !actor.permissions.has("package.receive")) return [];
  return actor.membershipRoles.filter(m =>
    (m.roleCode === "WAREHOUSE_STAFF" || m.roleCode === "WAREHOUSE_ADMIN") &&
    actor.roles.includes(m.roleCode)
  ).map(m => m.warehouseId);
}

export function canApproveAt(actor: ActorContext, origin: string | null) {
  return actor.permissions.has("booking.approve") ||
    (!!origin && counterWarehouses(actor).includes(origin));
}
