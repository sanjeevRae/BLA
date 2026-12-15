import { StatusBadge } from "@/components/ui/StatusBadge";
import type { InvitationView } from "@/server/services/invitations";
import { formatDateTime, roleLabel } from "./ui";

/**
 * One approval-queue row. Presentational only — the parent owns the
 * approve/reject state and dialogs. Only a Super Admin can approve,
 * and never their own invitation; other viewers see the reason
 * instead of buttons that would fail.
 */
export function InvitationQueueRow({
  invitation,
  currentUserId,
  currentUserRole,
  busy,
  onApprove,
  onReject,
  onResend,
}: {
  invitation: InvitationView;
  currentUserId: string;
  currentUserRole?: string | null;
  busy?: boolean;
  onApprove?: (invitation: InvitationView) => void;
  onReject?: (invitation: InvitationView) => void;
  onResend?: (invitation: InvitationView) => void;
}) {
  const isOwn = invitation.invitedById === currentUserId;
  const canApprove = !isOwn && currentUserRole === "SUPER_ADMIN";
  return (
    <li className="flex flex-wrap items-center gap-3 py-3">
      <div className="min-w-[220px] flex-1 leading-tight">
        <div className="text-[13px] font-semibold text-ink">{invitation.email}</div>
        <div className="text-[12px] text-slate2">
          Invited by {invitation.invitedByName} · {formatDateTime(invitation.createdAt)} ·
          expires {formatDateTime(invitation.expiresAt)}
        </div>
      </div>
      <span className="rounded-md bg-accentbg px-2.5 py-1 text-[11px] font-semibold text-brand">
        {roleLabel(invitation.roleCode)}
      </span>
      <StatusBadge domain="generic" status={invitation.status} />
      {!canApprove ? (
        <>
          <p className="w-full text-[12px] text-slate2 sm:w-auto">
            {isOwn
              ? "Waiting for Super Admin approval — you invited this user, so you cannot approve it yourself. The invitee is emailed only after approval."
              : "Waiting for Super Admin approval. The invitee is emailed only after approval."}
          </p>
          {onResend ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => onResend(invitation)}
              className="inline-flex min-h-[44px] items-center rounded-md border border-line bg-surface px-3 text-[13px] font-semibold text-ink disabled:opacity-60"
            >
              Remind Super Admins
            </button>
          ) : null}
        </>
      ) : (
        <div className="flex gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => onApprove?.(invitation)}
            className="inline-flex min-h-[44px] items-center rounded-md bg-brand px-3 text-[13px] font-semibold text-white disabled:opacity-60"
          >
            Approve
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => onReject?.(invitation)}
            className="inline-flex min-h-[44px] items-center rounded-md border border-line bg-surface px-3 text-[13px] font-semibold text-reddeep disabled:opacity-60"
          >
            Reject
          </button>
        </div>
      )}
    </li>
  );
}
