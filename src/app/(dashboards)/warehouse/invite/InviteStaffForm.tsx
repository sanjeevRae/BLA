"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import {
  createInvitationAction,
  resendInvitationAction,
  revokeInvitationAction,
} from "@/server/actions/invitations";
import {
  ErrorBox,
  SectionCard,
  inputClass,
  labelClass,
  primaryButtonClass,
  subtleButtonClass,
} from "@/components/warehouses/ui";

export interface InviteWarehouseOption {
  id: string;
  code: string;
  name: string;
}

export interface PendingInvite {
  id: string;
  email: string;
  roleCode: string;
  warehouseName: string | null;
  status: string;
  expiresAt: string;
}

/**
 * Warehouse Admin staff invitations. Scope is enforced server-side in
 * invitations.ts and unchanged here: a Warehouse Admin may invite
 * WAREHOUSE_STAFF only, and only into a warehouse they are a member
 * of, and the invitation is PENDING immediately (no Super Admin
 * approval — that policy applies to Admin invitations). This form
 * therefore offers no role choice and only the actor's own
 * warehouses.
 */
export function InviteStaffForm({
  warehouses,
  pending,
}: {
  warehouses: InviteWarehouseOption[];
  pending: PendingInvite[];
}) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [warehouseId, setWarehouseId] = useState(warehouses[0]?.id ?? "");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    setLink(null);
    setBusy(true);
    const result = await createInvitationAction({
      email,
      roleCode: "WAREHOUSE_STAFF",
      warehouseId,
    });
    setBusy(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    if (result.data.emailSent) {
      setNotice(`Invitation email sent to ${result.data.email}. The link expires in 7 days.`);
    } else {
      setLink(`/accept-invitation?token=${result.data.token}`);
      setNotice(
        `Invitation created, but the email to ${result.data.email} could not be sent — share this link manually:`,
      );
    }
    setEmail("");
    router.refresh();
  }

  async function act(kind: "revoke" | "resend", invite: PendingInvite) {
    setBusy(true);
    setError(null);
    setNotice(null);
    setLink(null);
    const result =
      kind === "revoke"
        ? await revokeInvitationAction(invite.id)
        : await resendInvitationAction(invite.id);
    setBusy(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    if (kind === "revoke") {
      setNotice(`Invitation for ${invite.email} revoked.`);
    } else if ("emailSent" in result.data && result.data.emailSent) {
      setNotice(`Fresh invitation email sent to ${invite.email}.`);
    } else if ("token" in result.data && result.data.token) {
      setLink(`/accept-invitation?token=${result.data.token}`);
      setNotice(`Email could not be sent to ${invite.email} — share this fresh link manually:`);
    }
    router.refresh();
  }

  return (
    <div className="grid gap-5">
      <SectionCard title="Invite warehouse staff">
        <p className="mb-4 text-[13px] leading-relaxed text-ink-2">
          Invite a new Warehouse Staff member into one of your warehouses. The accept link
          is emailed to them and expires in 7 days. Inviting Warehouse Admins or company
          roles is an Admin task.
        </p>
        {warehouses.length === 0 ? (
          <p className="text-[13px] text-ink-2">
            You have no active warehouse membership, so there is nowhere to invite staff
            into. Ask an Admin to assign you to a warehouse first.
          </p>
        ) : (
          <form onSubmit={onSubmit} noValidate className="flex flex-wrap items-end gap-3">
            <div className="min-w-[220px] flex-1">
              <label htmlFor="invite-staff-email" className={labelClass}>
                Email
              </label>
              <input
                id="invite-staff-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className={inputClass}
                placeholder="new.staff@company.com"
                required
              />
            </div>
            <div>
              <label htmlFor="invite-staff-warehouse" className={labelClass}>
                Your warehouse
              </label>
              <select
                id="invite-staff-warehouse"
                value={warehouseId}
                onChange={(e) => setWarehouseId(e.target.value)}
                className={inputClass}
              >
                {warehouses.map((warehouse) => (
                  <option key={warehouse.id} value={warehouse.id}>
                    {warehouse.name} ({warehouse.code})
                  </option>
                ))}
              </select>
            </div>
            <button type="submit" disabled={busy} className={primaryButtonClass}>
              {busy ? "Sending…" : "Invite staff"}
            </button>
          </form>
        )}
        {notice !== null && (
          <div className="mt-3 rounded-md border border-line bg-greenbg px-3 py-2 text-[13px] text-ink">
            {notice}
            {link !== null && (
              <>
                {" "}
                <span className="break-all font-mono text-[12px]">{link}</span>{" "}
                <button
                  type="button"
                  className="font-semibold text-brand underline"
                  onClick={() => {
                    void navigator.clipboard?.writeText(`${window.location.origin}${link}`);
                  }}
                >
                  Copy link
                </button>
              </>
            )}
          </div>
        )}
        {error !== null && (
          <div className="mt-3">
            <ErrorBox message={error} />
          </div>
        )}
      </SectionCard>

      <SectionCard title={`Pending invitations (${pending.length})`}>
        {pending.length === 0 ? (
          <p className="text-[13px] text-ink-2">No invitations are waiting to be accepted.</p>
        ) : (
          <div className="grid gap-2">
            {pending.map((invite) => (
              <div
                key={invite.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-[13px]"
              >
                <div>
                  <p className="font-semibold text-ink">{invite.email}</p>
                  <p className="text-ink-2">
                    {invite.roleCode.replaceAll("_", " ")}
                    {invite.warehouseName ? ` · ${invite.warehouseName}` : ""} · expires{" "}
                    {new Date(invite.expiresAt).toLocaleDateString("en-GB")}
                  </p>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void act("resend", invite)}
                    className={subtleButtonClass}
                  >
                    Resend
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void act("revoke", invite)}
                    className={subtleButtonClass}
                  >
                    Revoke
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </SectionCard>
    </div>
  );
}
