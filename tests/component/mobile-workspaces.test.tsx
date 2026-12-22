// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ROLE_LANDING_PATH, ROLE_PERMISSIONS, ROLES } from "@/lib/permissions/catalog";
import { ROLE_TO_DASHBOARD, visibleNavItems } from "@/lib/navigation/registry";
import { generateTrackingId } from "@/lib/bookings/tracking";
import { LoginForm } from "@/components/auth/LoginForm";
import { ConnectionNotice } from "@/components/mobile/ConnectionNotice";
import { MobileWorkspace } from "@/components/mobile/MobileWorkspace";
import { PickupForm, PickupCollectionForm } from "@/components/deliveries/forms";
import { ReceivingForm } from "@/components/warehouse-ops/forms";
import {
  canScan, externalAction, internalUrl, origin, parseMessage, readLabel,
} from "../../apps/mobile/src/protocol";

const { push, confirm, preview, receive } = vi.hoisted(() => ({
  push: vi.fn(), confirm: vi.fn(), preview: vi.fn(), receive: vi.fn(),
}));
const resume = vi.hoisted(() => vi.fn());
vi.mock("@/server/actions/bookings", () => ({ canResumeBookingAction: resume }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
  usePathname: () => "/rider/batches/demo",
}));
vi.mock("@/server/actions/deliveries", () => ({
  confirmPickupAction: confirm,
  confirmPickupCollectionAction: confirm,
}));
vi.mock("@/server/actions/warehouse-ops", () => ({
  previewReceivingAction: preview, receivePackageAction: receive,
}));

vi.mock("@/app/(public)/login/actions", () => ({ loginAction: vi.fn() }));

it("keeps credentials out of URLs even before hydration", () => {
  const { container } = render(<LoginForm />);
  expect(container.querySelector("form")?.method).toBe("post");
});

const bridge = { postMessage: vi.fn() };
beforeEach(() => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Android BLAMobile/1");
  vi.stubGlobal("ReactNativeWebView", bridge);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function scan(trackingId: string) {
  fireEvent.click(screen.getByRole("button", { name: /Scan label/ }));
  const { requestId } = JSON.parse(bridge.postMessage.mock.lastCall![0]);
  const event = new CustomEvent("bla:label", { detail: { trackingId, requestId } });
  fireEvent(window, event);
  return requestId;
}

it.each(ROLES)("accepts the real menu for $code and restricts the scanner to field forms", ({ code, name }) => {
  const home = ROLE_LANDING_PATH[code];
  const links = visibleNavItems(new Set(ROLE_PERMISSIONS[code]), ROLE_TO_DASHBOARD[code]);
  const pathname = home + (code === "RIDER" ? "/batches/demo" : "/operations");
  const message = parseMessage(origin + home, JSON.stringify({
    type: "workspace", home, title: name, pathname, links,
    workspaces: [{ href: home, label: name }],
  }));
  if (message?.type !== "workspace") throw Error("Missing workspace");
  const request = { type: "scan" as const, pathname, requestId: crypto.randomUUID() };
  expect(canScan(message, request)).toBe(["RIDER", "WAREHOUSE_ADMIN", "WAREHOUSE_STAFF"].includes(code));
  expect(canScan(message, { ...request, pathname: "/rider/batches/other" })).toBe(false);
});

it("rejects external pages, forged navigation and unsafe labels", () => {
  for (const link of ["javascript:alert(1)", "file:///test", origin + ".example/", origin + "@example.org/", "http://bla.chitratech.com.np/"]) {
    expect(internalUrl(link)).toBe(false);
    expect(externalAction(link)).toBeNull();
    expect(parseMessage(link, '{"type":"leave"}')).toBeNull();
  }
  const id = generateTrackingId();
  expect(readLabel(origin + "/track/" + id)).toBe(id);
  expect(readLabel("/track/" + id)).toBe(id);
  expect(readLabel(id.slice(0, -1) + ((Number(id.at(-1)) + 1) % 10))).toBeNull();
  expect(readLabel("//other.example/track/" + id)).toBeNull();
  expect(readLabel("https://other.example/track/" + id)).toBeNull();
  expect(readLabel(origin + "/track/" + id + "?redirect=1")).toBeNull();
  render(<MobileWorkspace title="Rider" home="/rider" links={[{ href: "/rider/cod", label: "COD" }]}
    workspaces={[{ href: "/rider", label: "Rider" }]} />);
  for (const detail of ["/admin", "https://other.example", "/rider/cod"]) {
    fireEvent(window, new CustomEvent("bla:navigate", { detail }));
  }
  expect(push.mock.calls).toEqual([["/rider/cod"]]);
});

it.each([PickupForm, PickupCollectionForm])("matches pending scans once and waits for explicit confirmation", (Form) => {
  const first = generateTrackingId();
  const second = generateTrackingId();
  render(<Form batchId="demo" pending={[{ trackingId: first, assignmentId: "1" }, { trackingId: second, assignmentId: "2" }]} />);
  expect(screen.getAllByRole("checkbox", { checked: false })).toHaveLength(2);
  scan("BLA-0000000001");
  expect(screen.getAllByRole("checkbox", { checked: false })).toHaveLength(2);
  scan(generateTrackingId());
  expect(screen.getAllByRole("checkbox", { checked: false })).toHaveLength(2);
  const requestId = scan(first);
  fireEvent(window, new CustomEvent("bla:label", { detail: { trackingId: second, requestId } }));
  scan(first);
  expect(screen.getAllByRole("checkbox", { checked: true })).toHaveLength(1);
  expect(confirm).not.toHaveBeenCalled();
  if (Form === PickupForm) {
    vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "Confirm pickup" }));
    expect(confirm).not.toHaveBeenCalled();
  }
});

it("invalidates the receiving preview on a different label and rejects a bad check digit", async () => {
  const id = generateTrackingId();
  preview.mockResolvedValue({ success: true, data: {
    found: true, state: "RECEIVABLE",
    package: { trackingId: id, recipientName: "Demo recipient" },
  } });
  render(<ReceivingForm warehouseId="one" />);
  scan(id);
  expect(preview).toHaveBeenCalledWith("one", id);
  await screen.findByText(id);
  preview.mockResolvedValueOnce({ success: true, data: { found: false } });
  scan(generateTrackingId());
  await screen.findByText(/No package found/);
  expect(screen.queryByText(id)).toBeNull();
  scan("BLA-0000000001");
  expect(screen.getByText(/Invalid tracking ID/)).toBeTruthy();
  expect(preview).toHaveBeenCalledTimes(2);
  expect(receive).not.toHaveBeenCalled();
});

it("prevents accidental repeats after an interruption and never replays a submission", () => {
  const save = vi.fn();
  render(<><ConnectionNotice /><button onClick={save}>Confirm delivery</button></>);
  const button = screen.getByText("Confirm delivery");
  fireEvent.click(button);
  fireEvent(window, new Event("offline"));
  expect(screen.getByText("Offline · Updates paused")).toBeTruthy();
  fireEvent.click(button);
  fireEvent(window, new Event("online"));
  fireEvent.click(button);
  expect(screen.getByText("Network available · Check your work")).toBeTruthy();
  expect(save).toHaveBeenCalledTimes(1);
});

it.each([true, false])("resumes an interrupted booking only for the original user (%s)", async (allowed) => {
  resume.mockResolvedValueOnce(allowed);
  const submit = vi.fn((event: Event) => event.preventDefault());
  render(<><ConnectionNotice userId="u1" /><form data-booking-draft onSubmit={e => {
    e.preventDefault(); submit(e.nativeEvent);
  }}>
    <input defaultValue="Draft" /><button>Book</button>
  </form></>);
  fireEvent(window, new Event("offline"));
  fireEvent.click(screen.getByText("Book"));
  fireEvent(window, new Event("online"));
  fireEvent.click(screen.getByText("Resume draft"));
  if (allowed) await screen.findByRole("button", { name: "Book" });
  else await screen.findByText(/Session changed/);
  await vi.waitFor(() => expect(screen.queryByText(/Checking account/)).toBeNull());
  expect(resume).toHaveBeenCalledWith("u1");
  expect(submit).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue("Draft")).toBeTruthy();
  fireEvent.click(screen.getByText("Book"));
  expect(submit).toHaveBeenCalledTimes(allowed ? 1 : 0);
});

it("allows loading scans only on the current driver home", () => {
  const pathname = "/transport-driver";
  const workspace = { type: "workspace" as const, home: pathname, pathname, title: "Driver", links: [], workspaces: [] };
  const request = { type: "scan" as const, pathname, requestId: crypto.randomUUID() };
  expect(canScan(workspace, request)).toBe(true);
  expect(canScan(workspace, { ...request, pathname: "/transport-driver/reports" })).toBe(false);
});

it("ends pickup processing after a lost response without resubmitting", async () => {
  const id = generateTrackingId();
  let reject!: (error: Error) => void;
  confirm.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  render(<PickupForm batchId="demo" pending={[{ trackingId: id, assignmentId: "a" }]} />);
  scan(id);
  fireEvent.click(screen.getByRole("button", { name: "Confirm pickup" }));
  const busy = screen.getByRole("button", { name: "Confirming…" });
  expect(busy.getAttribute("aria-busy")).toBe("true");
  fireEvent.click(busy);
  reject(new Error("connection dropped"));
  await screen.findByText(/Check the latest record/);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Confirm pickup" }).getAttribute("aria-busy")).toBe("false");
});

it("allows another parcel lookup after the connection drops", async () => {
  preview.mockRejectedValueOnce(new Error("offline"));
  render(<ReceivingForm warehouseId="one" />);
  scan(generateTrackingId());
  await screen.findByText(/Could not check the parcel/);
  preview.mockResolvedValueOnce({ success: true, data: { found: false } });
  fireEvent.click(screen.getByText("Look up"));
  await screen.findByText(/No package found/);
  expect(preview).toHaveBeenCalledTimes(2);
  expect(screen.getByText("Look up").hasAttribute("disabled")).toBe(false);
  expect(receive).not.toHaveBeenCalled();
});
