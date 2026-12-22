"use client";

import { canResumeBookingAction } from "@/server/actions/bookings";
import { useEffect, useRef, useState } from "react";

// Only the currently rendered document stays in memory. No customer data,
// proof uploads or mutations go into localStorage, service workers or retries.
export function ConnectionNotice({ userId }: { userId?: string }) {
  const resume = useRef<() => void>(() => {});
  const [draft, setDraft] = useState(false);
  const [state, setState] = useState<"ready" | "offline" | "review" | "checking" | "expired" | "failed">("ready");

  useEffect(() => {
    let interrupted = false;
    let revision = 0;
    const hasDraft = () => !!userId && !!document.querySelector("form[data-booking-draft]");
    function offline() {
      revision++;
      setDraft(hasDraft());
      interrupted = true;
      document.documentElement.dataset.blaInterrupted = "true";
      setState("offline");
    }
    function online() {
      if (!interrupted) return;
      setDraft(hasDraft());
      setState("review");
    }
    resume.current = async () => {
      if (!interrupted || !navigator.onLine || !hasDraft() || !userId) return;
      const check = ++revision;
      setState("checking");
      try {
        const valid = await canResumeBookingAction(userId);
        if (revision !== check) return;
        if (!valid || !hasDraft()) return setState("expired");
        interrupted = false;
        delete document.documentElement.dataset.blaInterrupted;
        setState("ready");
        window.dispatchEvent(new Event("bla:resume"));
      } catch {
        if (revision === check) setState("failed");
      }
    };
    function protect(event: Event) {
      if (!interrupted || !(event.target instanceof Element)) return;
      // Keep the GPS panel accessible so the operator can stop sharing.
      if (event.target.closest("[data-tracking-controls], [data-connection-notice]")) return;
      if (event.type === "click" && !event.target.closest("a,button,input[type=submit],[role=button]")) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    if (!navigator.onLine) offline();
    window.addEventListener("offline", offline);
    window.addEventListener("online", online);
    document.addEventListener("click", protect, true);
    document.addEventListener("submit", protect, true);
    return () => {
      revision++;
      delete document.documentElement.dataset.blaInterrupted;
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", online);
      document.removeEventListener("click", protect, true);
      document.removeEventListener("submit", protect, true);
    };
  }, [userId]);

  if (state === "ready") return null;
  const canResume = draft && state !== "expired";
  return (
    <div data-connection-notice role="alert" className="flex items-center gap-3 bg-amber-50 px-4 py-3 text-sm text-amber-950">
      <div className="flex-1">
        <strong>{{
          offline: "Offline · Updates paused",
          review: "Network available · Check your work",
          checking: "Checking account…",
          expired: "Session changed. Reload to sign in.",
          failed: "Couldn’t reach BLA. Try again.",
        }[state]}</strong>
        <p className="text-xs">{canResume
          ? "Draft kept on this screen only. Nothing will be sent automatically."
          : "Check the latest record before retrying. Reloading clears edits."}</p>
      </div>
      <button type="button" className="min-h-11 rounded-xl bg-amber-950 disabled:opacity-40 px-3 font-semibold text-white"
        disabled={state === "offline" || state === "checking"}
        onClick={() => canResume ? resume.current() : window.location.reload()}>
        {canResume ? "Resume draft" : "Reload"}
      </button>
    </div>
  );
}
