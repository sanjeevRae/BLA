"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import {
  setServiceAreaActiveAction,
  updatePricingRuleAction,
} from "@/server/actions/pricing";
import type { PricingRuleView, ServiceAreaView } from "@/server/services/pricing";
import {
  ErrorBox,
  SectionCard,
  inputClass,
  labelClass,
  primaryButtonClass,
  subtleButtonClass,
} from "@/components/warehouses/ui";
import { formatPaisa } from "@/components/bookings/ui";

function paisaToNpr(paisa: string): string {
  return (Number(BigInt(paisa)) / 100).toFixed(2);
}

function RuleForm({ rule }: { rule: PricingRuleView }) {
  const router = useRouter();
  const [baseRateNpr, setBaseRateNpr] = useState(paisaToNpr(rule.baseRatePaisa));
  const [perKgRateNpr, setPerKgRateNpr] = useState(paisaToNpr(rule.perKgRatePaisa));
  const [minWeightKg, setMinWeightKg] = useState(rule.minWeightKg ?? "");
  const [maxWeightKg, setMaxWeightKg] = useState(rule.maxWeightKg ?? "");
  const [volumetricDivisor, setVolumetricDivisor] = useState(String(rule.volumetricDivisor));
  const [isActive, setIsActive] = useState(rule.isActive);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    const result = await updatePricingRuleAction(rule.id, {
      baseRateNpr,
      perKgRateNpr,
      minWeightKg: minWeightKg.trim() || null,
      maxWeightKg: maxWeightKg.trim() || null,
      volumetricDivisor: Number(volumetricDivisor),
      isActive,
    });
    setBusy(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    setNotice("Saved. New bookings use this tariff; existing bookings keep their booked charge.");
    router.refresh();
  }

  const route = `${rule.originAreaName ?? "Any origin"} → ${rule.destinationAreaName ?? "Any destination"}`;
  return (
    <form onSubmit={onSubmit} className="rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[14px] font-semibold text-ink">
          {rule.shippingServiceName} ({rule.shippingServiceCode}) · {route}
        </p>
        <span className="text-[12px] font-semibold text-ink-2">
          {rule.isActive ? "Active" : "Inactive"} · now {formatPaisa(BigInt(rule.baseRatePaisa))} +{" "}
          {formatPaisa(BigInt(rule.perKgRatePaisa))}/kg
        </span>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-3">
        <div>
          <label htmlFor={`base-${rule.id}`} className={labelClass}>Base rate (NPR)</label>
          <input id={`base-${rule.id}`} type="number" min="0" step="0.01" required value={baseRateNpr} onChange={(e) => setBaseRateNpr(e.target.value)} className={inputClass} />
        </div>
        <div>
          <label htmlFor={`perkg-${rule.id}`} className={labelClass}>Per kg (NPR)</label>
          <input id={`perkg-${rule.id}`} type="number" min="0" step="0.01" required value={perKgRateNpr} onChange={(e) => setPerKgRateNpr(e.target.value)} className={inputClass} />
        </div>
        <div>
          <label htmlFor={`divisor-${rule.id}`} className={labelClass}>Volumetric divisor</label>
          <input id={`divisor-${rule.id}`} type="number" min="100" step="1" required value={volumetricDivisor} onChange={(e) => setVolumetricDivisor(e.target.value)} className={inputClass} />
        </div>
        <div>
          <label htmlFor={`minw-${rule.id}`} className={labelClass}>Min weight kg (optional)</label>
          <input id={`minw-${rule.id}`} type="number" min="0" step="0.001" value={minWeightKg} onChange={(e) => setMinWeightKg(e.target.value)} className={inputClass} />
        </div>
        <div>
          <label htmlFor={`maxw-${rule.id}`} className={labelClass}>Max weight kg (optional)</label>
          <input id={`maxw-${rule.id}`} type="number" min="0" step="0.001" value={maxWeightKg} onChange={(e) => setMaxWeightKg(e.target.value)} className={inputClass} />
        </div>
        <label className="flex items-center gap-2 self-end pb-2 text-[13px] font-medium text-ink">
          <input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} />
          Active for new bookings
        </label>
      </div>
      {error ? <div className="mt-3"><ErrorBox message={error} /></div> : null}
      {notice ? <p className="mt-3 text-[13px] text-ink">{notice}</p> : null}
      <button type="submit" disabled={busy} className={`${primaryButtonClass} mt-3`}>
        {busy ? "Saving…" : "Save tariff"}
      </button>
    </form>
  );
}

function AreaRow({ area, canManage }: { area: ServiceAreaView; canManage: boolean }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function toggle() {
    setBusy(true);
    setError(null);
    const result = await setServiceAreaActiveAction(area.id, !area.isActive);
    setBusy(false);
    if (!result.success) {
      setError(result.error);
      return;
    }
    router.refresh();
  }
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3">
      <div className="text-[13px]">
        <p className="font-semibold text-ink">
          {area.name} · {area.district}{area.city ? `, ${area.city}` : ""} ({area.province})
        </p>
        <p className="text-ink-2">
          Served by {area.servingWarehouseName} ({area.servingWarehouseCode}) ·{" "}
          {area.isActive ? "Active" : "Inactive"}
        </p>
        {error ? <p className="mt-1 text-[12px] text-red">{error}</p> : null}
      </div>
      {canManage ? (
        <button type="button" disabled={busy} onClick={() => void toggle()} className={subtleButtonClass}>
          {busy ? "Saving…" : area.isActive ? "Deactivate" : "Activate"}
        </button>
      ) : null}
    </div>
  );
}

export function PricingAdmin({
  rules,
  areas,
  canManageAreas,
}: {
  rules: PricingRuleView[];
  areas: ServiceAreaView[];
  canManageAreas: boolean;
}) {
  return (
    <div className="grid gap-5">
      <SectionCard title={`Pricing rules (${rules.length})`}>
        <p className="mb-4 text-[13px] leading-relaxed text-ink-2">
          Tariffs are configuration, not code. Editing a rule changes future bookings only;
          every existing booking keeps the charge snapshotted when it was booked. If no
          active rule covers a service and route, booking is refused until a tariff exists.
        </p>
        <div className="grid gap-3">
          {rules.map((rule) => (
            <RuleForm key={rule.id} rule={rule} />
          ))}
          {rules.length === 0 ? (
            <p className="text-[13px] text-ink-2">No pricing rules exist yet. Ask a Super Admin to seed the tariff.</p>
          ) : null}
        </div>
      </SectionCard>
      <SectionCard title={`Service areas (${areas.length})`}>
        <p className="mb-4 text-[13px] leading-relaxed text-ink-2">
          An active area routes its district to the serving warehouse. Deactivating an area
          stops that routing for new bookings; parcels already booked are unaffected.
        </p>
        <div className="grid gap-2">
          {areas.map((area) => (
            <AreaRow key={area.id} area={area} canManage={canManageAreas} />
          ))}
          {areas.length === 0 ? (
            <p className="text-[13px] text-ink-2">No service areas exist yet.</p>
          ) : null}
        </div>
      </SectionCard>
    </div>
  );
}
