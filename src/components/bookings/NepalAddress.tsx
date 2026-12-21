"use client";

import type { NepalLocalLevel } from "@prisma/client";
import { inputClass, labelClass } from "@/components/warehouses/ui";

export type AddressSelection = {
  recipientProvince: string;
  recipientDistrict: string;
  recipientCity: string;
  recipientMunicipality: string;
  recipientWard: string;
  localLevelId?: number;
};

export const emptyAddress: AddressSelection = {
  recipientProvince: "", recipientDistrict: "", recipientCity: "",
  recipientMunicipality: "", recipientWard: "", localLevelId: undefined,
};

export function NepalAddress({ levels, value, onChange }: {
  levels: NepalLocalLevel[];
  value: AddressSelection;
  onChange: (next: AddressSelection) => void;
}) {
  const province = value.recipientProvince;
  const district = value.recipientDistrict;
  const provinces = [...new Set(levels.map(row => row.province))];
  const local = levels.filter(row => row.province === province);
  const districts = [...new Set(local.map(row => row.district))];
  const cities = local.filter(row => row.district === district);
  const selected = cities.find(row => row.id === value.localLevelId);

  function chooseLevel(id: string) {
    const level = cities.find(row => row.id === Number(id));
    onChange({
      ...emptyAddress, recipientProvince: province, recipientDistrict: district,
      recipientCity: level?.city ?? "", recipientMunicipality: level?.municipality ?? "",
      localLevelId: level?.id,
    });
  }

  return <>
    <label>
      <span className={labelClass}>Province</span>
      <select required className={inputClass} value={province}
        onChange={e => onChange({ ...emptyAddress, recipientProvince: e.target.value })}>
        <option value="">Select province</option>
        {provinces.map(name => <option key={name}>{name}</option>)}
      </select>
    </label>
    <label>
      <span className={labelClass}>District</span>
      <select required disabled={!province} className={inputClass} value={district}
        onChange={e => onChange({ ...emptyAddress, recipientProvince: province, recipientDistrict: e.target.value })}>
        <option value="">Select district</option>
        {districts.map(name => <option key={name}>{name}</option>)}
      </select>
    </label>
    {(["city", "municipality"] as const).map(field => (
      <label key={field}>
        <span className={labelClass}>{field === "city" ? "City / town" : "Municipality"}</span>
        <select required disabled={!district} className={inputClass} value={selected?.id ?? ""}
          onChange={e => chooseLevel(e.target.value)}>
          <option value="">Select {field === "city" ? "city or town" : "municipality"}</option>
          {cities.map(row => <option key={row.id} value={row.id}>{row[field]}</option>)}
        </select>
      </label>
    ))}
    <label>
      <span className={labelClass}>Ward</span>
      <select required disabled={!selected} className={inputClass} value={value.recipientWard}
        onChange={e => onChange({ ...value, recipientWard: e.target.value })}>
        <option value="">Select ward</option>
        {Array.from({ length: selected?.wardCount ?? 0 }, (_, i) =>
          <option key={i + 1} value={i + 1}>{i + 1}</option>)}
      </select>
    </label>
  </>;
}
