"use client";

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { isValidTrackingId } from "@/lib/bookings/tracking-format";
import { usePathname, useRouter } from "next/navigation";

type Link = { label: string; href: string };

function nativeBridge() {
  if (!navigator.userAgent.includes("BLAMobile/1")) return undefined;
  return (window as Window & {
    ReactNativeWebView?: { postMessage: (data: string) => void };
  }).ReactNativeWebView;
}

// Android 12+ requires requesting approximate and precise location
// together. The browser still has to obtain a fix before BLA starts GPS.
export async function prepareLocationPermission(): Promise<boolean> {
  const bridge = nativeBridge();
  if (!bridge || !navigator.userAgent.includes("Android")) return true;
  const requestId = crypto.randomUUID();
  return new Promise((resolve) => {
    const timeout = window.setTimeout(() => finish(false), 60_000);
    function finish(granted: boolean) {
      window.clearTimeout(timeout);
      window.removeEventListener("bla:location", receive);
      resolve(granted);
    }
    function receive(event: Event) {
      const detail = (event as CustomEvent).detail;
      if (detail?.requestId === requestId) finish(detail.granted === true);
    }
    window.addEventListener("bla:location", receive);
    bridge.postMessage(JSON.stringify({ type: "location", pathname: location.pathname, requestId }));
  });
}

export function MobileWorkspace({
  title, home, links, workspaces,
}: {
  title: string;
  home: string;
  links: Link[];
  workspaces: Link[];
}) {
  const pathname = usePathname();
  const router = useRouter();

  useEffect(() => {
    const bridge = nativeBridge();
    if (!bridge) return;
    const allowed = new Set([...links, ...workspaces].map((item) => item.href));
    function navigate(event: Event) {
      const href = (event as CustomEvent).detail;
      if (document.documentElement.dataset.blaInterrupted || !allowed.has(href)) return;
      if (href === pathname) router.refresh();
      else router.push(href);
    }
    window.addEventListener("bla:navigate", navigate);
    bridge.postMessage(JSON.stringify({ type: "workspace", title, home, pathname, links, workspaces }));
    return () => {
      window.removeEventListener("bla:navigate", navigate);
      bridge.postMessage(JSON.stringify({ type: "leave" }));
    };
  }, [title, home, links, workspaces, pathname, router]);

  return null;
}

const subscribe = () => () => {};

export function useMobileBridge() {
  return useSyncExternalStore(subscribe, () => !!nativeBridge(), () => false);
}

export function ScanLabel({
  onScan,
  disabled,
}: {
  onScan: (trackingId: string) => void;
  disabled: boolean;
}) {
  const supported = useMobileBridge();
  const request = useRef<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const pathname = usePathname();
  // A scan can arrive as soon as the button is enabled after a lookup.
  // Install the current handler before that button becomes interactive.
  useLayoutEffect(() => {
    if (!supported) return;
    function receive(event: Event) {
      const data = (event as CustomEvent).detail;
      if (!request.current || data?.requestId !== request.current) return;
      request.current = null;
      if (disabled || document.documentElement.dataset.blaInterrupted) return;
      if (typeof data.trackingId !== "string" || !isValidTrackingId(data.trackingId)) {
        setInvalid(true);
        return;
      }
      onScan(data.trackingId);
    }
    window.addEventListener("bla:label", receive);
    return () => window.removeEventListener("bla:label", receive);
  }, [disabled, onScan, supported]);

  if (!supported) return null;
  return (
    <button
      type="button"
      disabled={disabled}
      className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-primary bg-primary-light px-3 text-sm font-semibold text-primary-dark disabled:opacity-50"
      onClick={() => {
        request.current = crypto.randomUUID();
        setInvalid(false);
        nativeBridge()?.postMessage(JSON.stringify({ type: "scan", requestId: request.current, pathname }));
      }}
    >
      <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6m0-3h18" />
      </svg>
      Scan label
      {invalid && <span role="alert">Invalid tracking ID. Try again.</span>}
    </button>
  );
}
