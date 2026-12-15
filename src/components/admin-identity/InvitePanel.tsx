"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import { Dialog } from "@/components/ui/Dialog";
import { Select, TextArea, TextInput } from "@/components/ui/forms";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { ROLE_CODES } from "@/lib/permissions/catalog";
import {
  approveInvitationAction,
  createInvitationAction,
  rejectInvitationAction,
  resendInvitationAction,
  revokeInvitationAction,
} from "@/server/actions/invitations";
import type { InvitationView } from "@/server/services/invitations";
import { InvitationQueueRow } from "./InvitationQueueRow";
import {
  SectionCard,
  dangerButtonClass,
  formatDateTime,
  primaryButtonClass,
  roleLabel,
  subtleButtonClass,
} from "./ui";

/**
 * Invitations panel: create invitations, watch the pending list, and
 * work the approval queue. A Super Admin's invitations are
 * auto-approved and emailed immediately; privileged invitations from
 * an Admin wait here for Super Admin approval.
 */
export function InvitePanel({
  currentUserId,
  currentUserRole,
  queue,
  pending,
  warehouses,
  vendors,
}: {
  currentUserId: string;
  currentUserRole?: string | null;
  queue: InvitationView[];
  pending: InvitationView[];
  warehouses: { id: string; code: string; name: string }[];
  vendors: { id: string; businessName: string }[];
}) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [roleCode, setRoleCode] = useState<string>("WAREHOUSE_STAFF");
  const [warehouseId, setWarehouseId] = useState("");
  const [vendorId, setVendorId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [approveTarget, setApproveTarget] = useState<InvitationView | null>(null);
  const [rejectTarget, setRejectTarget] = useState<InvitationView | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [revokeTarget, setRevokeTarget] = useState<InvitationView | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  async function onCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    setLink(null);
    setBusy(true);
    try {
      const result = await createInvitationAction({
        email,
        roleCode: roleCode as (typeof ROLE_CODES)[number],
        warehouseId: warehouseId || null,
        vendorId: vendorId || null,
      });
      if (!result.success) {
        setError(result.error);
        return;
      }
      if (result.data.status === "PENDING_APPROVAL") {
        setLink(null);
        setNotice(
          `Waiting for Super Admin approval — ${result.data.email} has NOT been emailed yet. ` +
            "A Super Admin must approve it in the queue above; the accept link is emailed only after approval.",
        );
      } else if (result.data.emailSent) {
        setLink(null);
        setNotice(`Invitation email sent to ${result.data.email}. The link expires in 7 days.`);
      } else {
        setLink(`/accept-invitation?token=${result.data.token}`);
        setNotice(
          `Invitation created, but the email to ${result.data.email} could not be sent — share this link manually:`,
        );
      }
      setEmail("");
      router.refresh();
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  async function runAction(fn: () => Promise<{ success: boolean; error?: string }>) {
    setActionError(null);
    setBusy(true);
    try {
      const result = await fn();
      if (!result.success) {
        setActionError(result.error ?? "Action failed");
        return false;
      }
      router.refresh();
      return true;
    } catch {
      setActionError("Something went wrong. Please try again.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function onResend(invitation: InvitationView) {
    setActionError(null);
    setNotice(null);
    setLink(null);
    setBusy(true);
    try {
      const result = await resendInvitationAction(invitation.id);
      if (!result.success) {
        setActionError(result.error);
        return;
      }
      if (result.data.remindedApprovers) {
        setNotice(
          `Super Admins reminded — ${result.data.email} is still waiting for Super Admin approval and has not been emailed yet.`,
        );
      } else if (result.data.emailSent) {
        setNotice(`Invitation email resent to ${result.data.email}. The previous link no longer works.`);
      } else if (result.data.token) {
        setLink(`/accept-invitation?token=${result.data.token}`);
        setNotice(
          `Invitation resent, but the email to ${result.data.email} could not be sent — share this new link manually (the previous link no longer works):`,
        );
      }
      router.refresh();
    } catch {
      setActionError("Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <SectionCard title="Approval queue — privileged invitations">
        {queue.length === 0 ? (
          <p className="text-[13px] text-slate2">
            No privileged invitations are waiting for approval. Admin invitations created by an
            Admin appear here until a Super Admin approves or rejects them.
          </p>
        ) : (
          <ul className="divide-y divide-line">
            {queue.map((invitation) => (
              <InvitationQueueRow
                key={invitation.id}
                invitation={invitation}
                currentUserId={currentUserId}
                currentUserRole={currentUserRole}
                busy={busy}
                onApprove={setApproveTarget}
                onResend={onResend}
                onReject={(inv) => {
                  setRejectReason("");
                  setRejectTarget(inv);
                }}
              />
            ))}
          </ul>
        )}
        {actionError ? (
          <p role="alert" className="mt-3 text-[13px] font-medium text-reddeep">
            {actionError}
          </p>
        ) : null}
      </SectionCard>

      <SectionCard title="Invite a new user">
        <form onSubmit={onCreate} noValidate className="grid gap-3 sm:grid-cols-2">
          <TextInput
            label="Email"
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="new.user@company.com"
          />
          <Select
            label="Role"
            value={roleCode}
            onChange={(e) => setRoleCode(e.target.value)}
            hint={
              roleCode === "SUPER_ADMIN" || roleCode === "ADMIN"
                ? currentUserRole === "SUPER_ADMIN"
                  ? "Privileged role — as Super Admin, your invitation is approved automatically and emailed immediately."
                  : "Privileged role — a Super Admin must approve this invitation before it can be used."
                : undefined
            }
          >
            {ROLE_CODES.map((code) => (
              <option key={code} value={code}>
                {roleLabel(code)}
              </option>
            ))}
          </Select>
          <Select
            label="Warehouse (optional)"
            value={warehouseId}
            onChange={(e) => setWarehouseId(e.target.value)}
            hint="Only for Warehouse Admin, Warehouse Staff, Rider and Line-haul Driver roles."
          >
            <option value="">No warehouse</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.code} — {w.name}
              </option>
            ))}
          </Select>
          <Select
            label="Vendor (optional)"
            value={vendorId}
            onChange={(e) => setVendorId(e.target.value)}
            hint="Only for the Vendor role — the invitee joins this organisation."
          >
            <option value="">No vendor</option>
            {vendors.map((v) => (
              <option key={v.id} value={v.id}>
                {v.businessName}
              </option>
            ))}
          </Select>
          <div className="sm:col-span-2">
            <button type="submit" disabled={busy} className={primaryButtonClass}>
              Create invitation
            </button>
          </div>
        </form>
        {notice ? (
          <div className="mt-3 rounded-md border border-line bg-amberbg px-3 py-2 text-[13px] text-amberdeep">
            {notice}
          </div>
        ) : null}
        {link ? (
          <div className="mt-3 rounded-md border border-line bg-greenbg px-3 py-2 text-[13px] text-ink">
            <span className="break-all font-mono text-[12px]">{link}</span>{" "}
            <button
              type="button"
              className="font-semibold text-brand underline"
              onClick={() => {
                void navigator.clipboard?.writeText(
                  `${window.location.origin}${link}`,
                );
              }}
            >
              Copy link
            </button>
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="mt-3 text-[13px] font-medium text-reddeep">
            {error}
          </p>
        ) : null}
      </SectionCard>

      <SectionCard title={`Pending invitations (${pending.length})`}>
        {pending.length === 0 ? (
          <p className="text-[13px] text-slate2">No invitations are waiting to be accepted.</p>
        ) : (
          <ul className="divide-y divide-line">
            {pending.map((invitation) => (
              <li key={invitation.id} className="flex flex-wrap items-center gap-3 py-2.5">
                <div className="min-w-[200px] flex-1 leading-tight">
                  <div className="text-[13px] font-semibold text-ink">{invitation.email}</div>
                  <div className="text-[12px] text-slate2">
                    {roleLabel(invitation.roleCode)} · invited by {invitation.invitedByName} ·
                    expires {formatDateTime(invitation.expiresAt)}
                  </div>
                </div>
                <StatusBadge domain="generic" status={invitation.status} />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onResend(invitation)}
                  className={subtleButtonClass}
                >
                  Resend email
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setRevokeTarget(invitation)}
                  className={dangerButtonClass}
                >
                  Revoke
                </button>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>

      <Dialog
        open={approveTarget !== null}
        onClose={() => setApproveTarget(null)}
        title="Approve invitation"
        footer={
          <>
            <button type="button" className={subtleButtonClass} onClick={() => setApproveTarget(null)}>
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              className={primaryButtonClass}
              onClick={async () => {
                if (!approveTarget) return;
                setActionError(null);
                setNotice(null);
                setLink(null);
                setBusy(true);
                try {
                  const result = await approveInvitationAction(approveTarget.id);
                  if (!result.success) {
                    setActionError(result.error);
                    return;
                  }
                  if (result.data.emailSent) {
                    setNotice(`Approved — invitation email sent to ${result.data.email}.`);
                  } else {
                    setLink(`/accept-invitation?token=${result.data.token}`);
                    setNotice(
                      `Approved, but the email to ${result.data.email} could not be sent — share this link manually:`,
                    );
                  }
                  setApproveTarget(null);
                  router.refresh();
                } catch {
                  setActionError("Something went wrong. Please try again.");
                } finally {
                  setBusy(false);
                }
              }}
            >
              Approve invitation
            </button>
          </>
        }
      >
        <p className="text-[13px] text-ink">
          Approve the {approveTarget ? roleLabel(approveTarget.roleCode) : ""} invitation for{" "}
          <strong>{approveTarget?.email}</strong>? A fresh accept link is emailed to them
          immediately and they can create a privileged account.
        </p>
      </Dialog>

      <Dialog
        open={rejectTarget !== null}
        onClose={() => setRejectTarget(null)}
        title="Reject invitation"
        footer={
          <>
            <button type="button" className={subtleButtonClass} onClick={() => setRejectTarget(null)}>
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              className={dangerButtonClass}
              onClick={async () => {
                if (!rejectTarget) return;
                if (
                  await runAction(() =>
                    rejectInvitationAction(rejectTarget.id, rejectReason || undefined),
                  )
                ) {
                  setRejectTarget(null);
                }
              }}
            >
              Reject invitation
            </button>
          </>
        }
      >
        <p className="text-[13px] text-ink">
          Reject the {rejectTarget ? roleLabel(rejectTarget.roleCode) : ""} invitation for{" "}
          <strong>{rejectTarget?.email}</strong>? This is final — the invitation link can never be
          used, and a new invitation would have to be created instead.
        </p>
        <div className="mt-3">
          <TextArea
            label="Reason (optional)"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            rows={3}
            maxLength={500}
          />
        </div>
      </Dialog>

      <Dialog
        open={revokeTarget !== null}
        onClose={() => setRevokeTarget(null)}
        title="Revoke invitation"
        footer={
          <>
            <button type="button" className={subtleButtonClass} onClick={() => setRevokeTarget(null)}>
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              className={dangerButtonClass}
              onClick={async () => {
                if (!revokeTarget) return;
                if (await runAction(() => revokeInvitationAction(revokeTarget.id))) {
                  setRevokeTarget(null);
                }
              }}
            >
              Revoke invitation
            </button>
          </>
        }
      >
        <p className="text-[13px] text-ink">
          Revoke the invitation for <strong>{revokeTarget?.email}</strong>? The link stops working
          immediately and cannot be restored.
        </p>
      </Dialog>
    </div>
  );
}
