// No runtime server selector. A label, deep link or web message cannot
// change which origin receives credentials or has access to native actions.
export const origin = "https://bla.chitratech.com.np";

export function internalUrl(value: string): boolean {
  return value.startsWith(origin + "/") && !/[\\\u0000-\u001f]/.test(value);
}

export function externalAction(value: string): "Call" | "WhatsApp" | "Maps" | null {
  if (/^tel:\+?[0-9]{5,16}$/.test(value)) return "Call";
  if (/^https:\/\/wa\.me\/\d{10,16}\?text=/.test(value)) return "WhatsApp";
  if (value.startsWith("https://www.google.com/maps/dir/?")) return "Maps";
  return null;
}

// Pass only the identifier to the requesting form. The form checks
// the BLA check digit and the server authorises the eventual action.
export function readLabel(value: string): string | null {
  const prefix = origin + "/track/";
  const label = value.trim();
  const id = label.startsWith(prefix) ? label.slice(prefix.length)
    : label.startsWith("/track/") ? label.slice("/track/".length) : label;
  if (!/^BLA-\d{10}$/.test(id)) return null;
  // Validate the full number here so a damaged label leaves the camera
  // open. The standalone Expo kit cannot import the web application's code.
  let sum = 0;
  for (let i = 4; i < id.length; i++) {
    const digit = Number(id[i]) * (i % 2 === 0 ? 2 : 1);
    sum += digit > 9 ? digit - 9 : digit;
  }
  return sum % 10 === 0 ? id : null;
}

export interface MenuLink {
  label: string;
  href: string;
}

export interface Workspace {
  type: "workspace";
  title: string;
  home: string;
  pathname: string;
  links: MenuLink[];
  workspaces: MenuLink[];
}

export interface ScanRequest {
  type: "scan";
  requestId: string;
  pathname: string;
}

type LocationRequest = Omit<ScanRequest, "type"> & { type: "location" };
type Message = Workspace | ScanRequest | LocationRequest | { type: "leave" };

function validLinks(value: unknown, prefix: string): value is MenuLink[] {
  return Array.isArray(value) && value.length <= 60 && value.every((link) =>
    typeof link?.label === "string" && link.label.length <= 80 &&
    typeof link.href === "string" && /^\/[a-z-]+(?:\/[a-z-]+)*$/.test(link.href) &&
    (prefix === "" || link.href === prefix || link.href.startsWith(prefix + "/"))
  );
}

export function parseMessage(url: string, data: string): Message | null {
  if (!internalUrl(url) || data.length > 16384) return null;
  let message;
  try {
    message = JSON.parse(data);
  } catch {
    return null;
  }
  if (message?.type === "leave") return { type: "leave" };
  const path = message?.pathname;
  if (typeof path !== "string" || !/^\/[a-zA-Z0-9_/-]+$/.test(path)) return null;
  if (message.type === "scan" || message.type === "location") {
    if (typeof message.requestId !== "string" || !/^[0-9a-f-]{36}$/.test(message.requestId)) return null;
    return { type: message.type, requestId: message.requestId, pathname: path };
  }
  if (message.type !== "workspace" || typeof message.title !== "string" || message.title.length > 80 ||
      typeof message.home !== "string" || !/^\/[a-z-]+$/.test(message.home) ||
      !(path === message.home || path.startsWith(message.home + "/")) ||
      !validLinks(message.links, message.home) || !validLinks(message.workspaces, "") ||
      !message.workspaces.some((item: MenuLink) => item.href === message.home)) return null;
  return message;
}

export function canScan(workspace: Workspace, request: ScanRequest) {
  return request.pathname === workspace.pathname &&
    /^\/(?:transport-driver|rider\/batches\/[^/]+|(?:staff|warehouse)\/(?:operations|deliveries|transfers\/[^/]+|arrivals\/[^/]+))\/?$/.test(request.pathname);
}

export function dispatchScript(pathname: string, name: "navigate" | "label" | "location", detail: unknown) {
  return `if (location.origin === ${JSON.stringify(origin)} && location.pathname === ${JSON.stringify(pathname)}) {
    window.dispatchEvent(new CustomEvent("bla:${name}", { detail: ${JSON.stringify(detail)} }));
  } true;`;
}
