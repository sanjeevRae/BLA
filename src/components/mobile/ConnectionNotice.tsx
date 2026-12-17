"use client";

import { useEffect, useState } from "react";

// Only the currently rendered document stays in memory. No customer data,
// proof uploads or mutations go into localStorage, service workers or retries.
export function ConnectionNotice() {
  const [state, setState] = useState<"ready" | "offline" | "review">("ready");

  useEffect(() => {
    let interrupted = false;
    function offline() {
      interrupted = true;
      document.documentElement.dataset.blaInterrupted = "true";
      setState("offline");
    }
    function online() {
      if (interrupted) setState("review");
    }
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
      delete document.documentElement.dataset.blaInterrupted;
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", online);
      document.removeEventListener("click", protect, true);
      document.removeEventListener("submit", protect, true);
    };
  }, []);

  if (state === "ready") return null;
  return (
    <div data-connection-notice role="alert" className="flex items-center gap-3 bg-amber-50 px-4 py-3 text-sm text-amber-950">
      <div className="flex-1">
        <strong>{state === "offline" ? "Offline · Updates paused" : "Network available · Check your work"}</strong>
        <p className="text-xs">This view may be outdated. Orders and payments are not queued. Check the last submission before repeating it. Reload discards unsaved edits.</p>
      </div>
      <button type="button" className="min-h-11 rounded-xl bg-amber-950 disabled:opacity-40 px-3 font-semibold text-white"
        disabled={state === "offline"}
        onClick={() => window.location.reload()}>Reload</button>
    </div>
  );
}
