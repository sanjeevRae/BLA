// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const initiateReturnAction = vi.hoisted(() => vi.fn());
const refresh = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
}));

vi.mock("@/server/actions/deliveries", () => ({
  addBatchPackagesAction: vi.fn(),
  approveReturnAction: vi.fn(),
  cancelAssignmentAction: vi.fn(),
  cancelBatchAction: vi.fn(),
  closeBatchAction: vi.fn(),
  completeReturnAction: vi.fn(),
  confirmDeliveryAction: vi.fn(),
  confirmPickupAction: vi.fn(),
  confirmPickupCollectionAction: vi.fn(),
  createDeliveryBatchAction: vi.fn(),
  initiateReturnAction,
  inspectReturnAction: vi.fn(),
  recordDeliveryAttemptAction: vi.fn(),
  recordPickupAttemptAction: vi.fn(),
  reassignAssignmentAction: vi.fn(),
  reassignBatchAction: vi.fn(),
  regenerateOtpAction: vi.fn(),
  rejectReturnAction: vi.fn(),
  scanBackPackageAction: vi.fn(),
}));

import { InitiateReturnForm } from "@/components/deliveries/forms";

/**
 * Team B — InitiateReturnForm mounted on the returns list: without a
 * packageId it asks for the tracking ID and sends it to the existing
 * initiateReturnAction; with a packageId (package detail) it keeps
 * the original fixed-package behaviour. Server-side permission,
 * scope and status rules are covered by the integration suite.
 */

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("InitiateReturnForm", () => {
  it("opens a return by tracking ID from the returns list", async () => {
    initiateReturnAction.mockResolvedValue({
      success: true,
      data: { returnNumber: "RTN-42", status: "REQUESTED" },
    });
    render(<InitiateReturnForm />);

    fireEvent.change(screen.getByLabelText(/Tracking ID/), {
      target: { value: "  BLA-TEST-123  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Open return" }));

    await waitFor(() =>
      expect(screen.getByText(/Return RTN-42 opened \(status REQUESTED\)/)).toBeTruthy(),
    );
    expect(initiateReturnAction).toHaveBeenCalledWith({
      trackingId: "BLA-TEST-123",
      reason: "RECIPIENT_REFUSED",
      notes: null,
    });
    expect(refresh).toHaveBeenCalled();
  });

  it("surfaces the server refusal instead of pretending success", async () => {
    initiateReturnAction.mockResolvedValue({
      success: false,
      error: "A package in status DELIVERED cannot enter the return flow",
    });
    render(<InitiateReturnForm />);

    fireEvent.change(screen.getByLabelText(/Tracking ID/), {
      target: { value: "BLA-TEST-999" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Open return" }));

    await waitFor(() =>
      expect(
        screen.getByText("A package in status DELIVERED cannot enter the return flow"),
      ).toBeTruthy(),
    );
    expect(refresh).not.toHaveBeenCalled();
  });

  it("keeps fixed-package mode when packageId is supplied", async () => {
    initiateReturnAction.mockResolvedValue({
      success: true,
      data: { returnNumber: "RTN-43", status: "REQUESTED" },
    });
    render(<InitiateReturnForm packageId="pkg-1" />);

    expect(screen.queryByLabelText(/Tracking ID/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open return" }));

    await waitFor(() => expect(initiateReturnAction).toHaveBeenCalled());
    expect(initiateReturnAction).toHaveBeenCalledWith({
      packageId: "pkg-1",
      reason: "RECIPIENT_REFUSED",
      notes: null,
    });
  });
});
