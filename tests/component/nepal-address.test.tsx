// @vitest-environment jsdom
import { useState } from "react";
import { expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { emptyAddress, NepalAddress } from "@/components/bookings/NepalAddress";

const levels = [
  { id: 278, province: "Bagmati", district: "Chitwan", city: "Bharatpur", municipality: "Bharatpur Metropolitan City", wardCount: 29 },
  { id: 279, province: "Bagmati", district: "Chitwan", city: "Kalika", municipality: "Kalika Municipality", wardCount: 11 },
  { id: 300, province: "Gandaki", district: "Kaski", city: "Pokhara", municipality: "Pokhara Metropolitan City", wardCount: 33 },
];

function Form() {
  const [value, onChange] = useState(emptyAddress);
  return <NepalAddress levels={levels} value={value} onChange={onChange} />;
}

it("links city and municipality, and clears dependent choices on a branch change", () => {
  render(<Form />);
  const [province, district, city, municipality, ward] = screen.getAllByRole<HTMLSelectElement>("combobox");
  const select = (el: HTMLSelectElement, value: string) => fireEvent.change(el, { target: { value } });
  expect(ward.disabled).toBe(true);
  select(province, "Bagmati");
  select(district, "Chitwan");
  select(city, "278");
  expect(municipality.selectedOptions[0].text).toBe("Bharatpur Metropolitan City");
  expect(ward.options).toHaveLength(30);
  select(ward, "29");
  select(municipality, "279");
  expect(city.selectedOptions[0].text).toBe("Kalika");
  expect(ward.value).toBe("");
  expect(ward.options).toHaveLength(12);
  select(province, "Gandaki");
  expect([district.value, city.value, municipality.value, ward.value]).toEqual(["", "", "", ""]);
  expect(ward.disabled).toBe(true);
});
