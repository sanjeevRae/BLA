"use client";

import { useState, type FormEvent } from "react";

import { createInvitationAction } from "@/server/actions/invitations";
import {
  ErrorBox,
  SectionCard,
  inputClass,
  labelClass,
  primaryButtonClass,
} from "./ui";

/**
 * Invite a new user to this warehouse. The accept link is emailed to
 * the invitee; it is also shown once here as a manual fallback when
 * email fails. Only the token's hash is stored server-side.
 */
export function InviteUserForm({ warehouseId }: { warehouseId: string }) {
  const [email, setEmail] = useState("");
  const [roleCode, setRoleCode] = useState<"WAREHOUSE_ADMIN" | "WAREHOUSE_STAFF">(
    "WAREHOUSE_STAFF",
  );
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
    try {
      const result = await createInvitationAction({ email, roleCode, warehouseId });
      if (!result.success) {
        setError(result.error);
        setBusy(false);
        return;
      }
      if (result.data.status === "PENDING_APPROVAL") {
        setNotice(
          `Waiting for Super Admin approval — ${result.data.email} has NOT been emailed yet. ` +
            "A Super Admin must approve it in Users & Roles; the accept link is emailed only after approval.",
        );
      } else if (result.data.emailSent) {
        setNotice(`Invitation email sent to ${result.data.email}. The link expires in 7 days.`);
      } else {
        setLink(`/accept-invitation?token=${result.data.token}`);
        setNotice(
          `Invitation created, but the email to ${result.data.email} could not be sent — share this link manually:`,
        );
      }
      setEmail("");
      setBusy(false);
    } catch {
      setError("Something went wrong. Please try again.");
      setBusy(false);
    }
  }

  return (
    <SectionCard title="Invite a new user">
      <form onSubmit={onSubmit} noValidate className="flex flex-wrap items-end gap-3">
        <div className="min-w-[220px] flex-1">
          <label htmlFor="invite-email" className={labelClass}>
            Email
          </label>
          <input
            id="invite-email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className={inputClass}
            placeholder="new.staff@company.com"
            required
          />
        </div>
        <div>
          <label htmlFor="invite-role" className={labelClass}>
            Role at this warehouse
          </label>
          <select
            id="invite-role"
            value={roleCode}
            onChange={(e) => setRoleCode(e.target.value as typeof roleCode)}
            className={inputClass}
          >
            <option value="WAREHOUSE_ADMIN">Warehouse Admin</option>
            <option value="WAREHOUSE_STAFF">Warehouse Staff</option>
          </select>
        </div>
        <button type="submit" disabled={busy} className={primaryButtonClass}>
          Create invitation
        </button>
      </form>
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
  );
}
