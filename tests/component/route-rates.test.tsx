// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { RouteRatesForm } from "@/components/pricing/RouteRatesForm";

const save = vi.hoisted(() => vi.fn());
vi.mock("@/server/actions/pricing", () => ({ createRouteRatesAction: save }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

afterEach(cleanup);

it("reviews Excel CSV values, refuses the wrong origin and saves only after confirmation", async () => {
  const areas = ["Kathmandu", "Pokhara"].map((city, i) => ({
    name: city, city, id: "A" + i, district: i ? "Kaski" : city,
    servingWarehouseName: city, servingWarehouseCode: "WH" + i,
    isActive: true, province: i ? "Gandaki" : "Bagmati",
  }));
  render(<RouteRatesForm areas={areas} services={[{ id: "S", code: "STANDARD", name: "Standard" }]} />);
  fireEvent.change(screen.getAllByRole("combobox")[1], { target: { value: "A0" } });
  function load(source: string) {
    const csv = "\uFEFForigin_id,destination_id,destination,fee_npr\r\n" +
      source + ",A0,Area Kathmandu,100\r\n" + source + ",A1,Area Pokhara,150.50\r\n";
    fireEvent.change(screen.getByLabelText("Load CSV"), {
      target: { files: [{ size: csv.length, text: async () => csv }] },
    });
  }
  load("A1");
  await screen.findByText(/Edit only fee_npr/);
  load("A0");
  await screen.findByText(/Review the fees/);
  expect(save).not.toHaveBeenCalled();
  save.mockResolvedValue({ success: true, data: 2 });
  fireEvent.click(screen.getByRole("button", { name: /Save route fees/ }));
  await screen.findByText(/Saved 2 route fees/);
  expect(save).toHaveBeenCalledWith({
    serviceId: "S", originId: "A0",
    rates: [{ destinationId: "A0", npr: "100" }, { destinationId: "A1", npr: "150.50" }],
  });
});
