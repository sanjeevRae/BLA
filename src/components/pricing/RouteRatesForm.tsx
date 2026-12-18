"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { createRouteRatesAction } from "@/server/actions/pricing";
import type { ServiceAreaView } from "@/server/services/pricing";
import { SectionCard, inputClass, primaryButtonClass, subtleButtonClass } from "@/components/warehouses/ui";

export function RouteRatesForm({ areas, services }: {
  areas: ServiceAreaView[];
  services: { id: string; name: string; code: string }[];
}) {
  const router = useRouter();
  const [origin, setOrigin] = useState("");
  const [service, setService] = useState(services.find(s => s.code === "STANDARD")?.id ?? services[0]?.id ?? "");
  const [rates, setRates] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const selected = areas.filter(a => rates[a.id]?.trim());
  const from = areas.find(a => a.id === origin);
  const header = "origin_id,destination_id,destination,fee_npr";
  function download() {
    const lines = areas.map(a => {
      const sample = from?.district === "Kathmandu" ?
        (a.district === "Kathmandu" ? "100" : a.city === "Pokhara" ? "150" : "") : "";
      const name = a.name.replace(/[^\p{L}\p{M}\p{N} .-]/gu, " ");
      return [origin, a.id, "Area " + name, rates[a.id] ?? sample].join(",");
    });
    const url = URL.createObjectURL(new Blob(["\uFEFF", [header, ...lines].join("\r\n")], { type: "text/csv" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "BLA-route-fees.csv";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function readFile(file: File) {
    setBusy(true);
    try {
      if (file.size > 250000) throw new Error();
      const [first, ...rows] = (await file.text()).trim().split(/\r?\n/);
      if (first !== header) throw new Error();
      const incoming = new Map<string, string>();
      const valid = new Set(areas.map(a => a.id));
      for (const row of rows) {
        if (!row.trim()) continue;
        const fields = row.split(",");
        const [source, id, , fee] = fields;
        if (fields.length !== 4 || source !== origin || !valid.has(id) || incoming.has(id) ||
          (fee && !/^\d{1,7}(?:\.\d{1,2})?$/.test(fee))) throw new Error();
        incoming.set(id, fee);
      }
      setRates(Object.fromEntries(incoming));
      setMessage("Review the fees below before saving.");
    } catch {
      setMessage("Use this origin’s CSV template. Edit only fee_npr.");
    } finally {
      setBusy(false);
    }
  }

  return <SectionCard title="Add flat route fees">
    <fieldset disabled={busy} className="grid min-w-0 gap-4 text-sm">
      <div className="grid gap-3 sm:grid-cols-2">
        <label>Service<select className={inputClass} value={service} onChange={e => {
          setService(e.target.value); setRates({}); setMessage("");
        }}>{services.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
        <label>From<select className={inputClass} value={origin} onChange={e => {
          setOrigin(e.target.value); setRates({}); setMessage("");
        }}>
          <option value="">Choose origin</option>
          {areas.map(a => <option key={a.id} value={a.id}>{a.name} · {a.servingWarehouseCode}</option>)}
        </select></label>
      </div>
      {from && <>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className={subtleButtonClass} onClick={download}>Download CSV template</button>
          <label>Load CSV <input className="max-w-full" type="file" accept=".csv" onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void readFile(file);
          }} /></label>
        </div>
        <p>Enter NPR per shipment. Leave blank to skip. Edit existing fees below.</p>
        <div className="grid max-h-80 gap-2 overflow-auto">
          {areas.map(a => <label key={a.id} className="grid grid-cols-[1fr_7rem] items-center gap-2">
            {a.name} · {a.servingWarehouseCode}
            <input className={inputClass} type="number" min="0" step="0.01" placeholder="NPR"
              value={rates[a.id] ?? ""} onChange={e => setRates({...rates, [a.id]: e.target.value})} />
          </label>)}
        </div>
        <button type="button" className={primaryButtonClass} disabled={!selected.length || !service}
          onClick={async () => {
            setBusy(true);
            try {
              const result = await createRouteRatesAction({ serviceId: service, originId: origin,
                rates: selected.map(a => ({ destinationId: a.id, npr: rates[a.id] })) });
              if (!result.success) return setMessage(result.error);
              setRates({});
              setMessage(`Saved ${result.data} route fees.`);
              router.refresh();
            } catch {
              setMessage("Check the saved rates before retrying.");
            } finally { setBusy(false); }
          }}>{busy ? "Processing…" : `Save route fees (${selected.length})`}</button>
      </>}
      {message && <p role="status">{message}</p>}
    </fieldset>
  </SectionCard>;
}
