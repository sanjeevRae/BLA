// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { NotificationsBell } from "@/components/operations/bell";

vi.mock("next/navigation", () => ({ usePathname: () => "/warehouse/bookings" }));
vi.mock("@/server/actions/operations", () => ({
  listMyNotificationsAction: vi.fn(),
  markAllNotificationsReadAction: vi.fn(),
  markNotificationReadAction: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

it("reuses the initial badge, pauses hidden reads and cancels polling on unmount", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ count: 4 }) });
  vi.stubGlobal("fetch", fetch);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const { unmount } = render(<NotificationsBell initialCount={1} userId="original" />);
  await advance(59_999);
  expect(fetch).not.toHaveBeenCalled();
  await advance(1);
  expect(fetch).toHaveBeenCalledWith("/api/notifications/unread-count", expect.objectContaining({
    cache: "no-store", headers: { "X-BLA-Viewer": "original" },
  }));
  expect(screen.getByRole("button", { name: "Notifications, 4 unread" })).toBeTruthy();
  hidden.mockReturnValue(true);
  document.dispatchEvent(new Event("visibilitychange"));
  await advance(180_000);
  expect(fetch).toHaveBeenCalledTimes(1);
  hidden.mockReturnValue(false);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(fetch).toHaveBeenCalledTimes(2);
  unmount();
  await advance(180_000);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("backs off on errors and never stacks requests on a slow network", async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockRejectedValueOnce(new Error("offline")).mockReturnValue(new Promise(() => {}));
  vi.stubGlobal("fetch", fetch);
  render(<NotificationsBell initialCount={0} />);
  await advance(60_000);
  await advance(119_999);
  expect(fetch).toHaveBeenCalledTimes(1);
  await advance(1);
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("online"));
  await advance(60_000);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1][1].signal.aborted).toBe(true);
});
