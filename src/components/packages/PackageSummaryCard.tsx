import type React from "react";
import { formatPaisa } from "@/components/bookings/ui";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { TD_ID_CLASS } from "@/components/ui/table-chrome";
import type { StatusDomain } from "@/lib/status/status-tones";

/**
 * PackageSummaryCard (V4 booking detail) — the booking-detail
 * package surface, replacing the packages table inside each shipment
 * block. Presentation only: it composes ONLY the fields the old table
 * (and its labelled badge stack) already exposed on PackageView.
 *
 * Field map (PackageView → card):
 * - trackingId          → header identifier (mono, TD_ID styling)
 * - operationalStatus   → "Operational" domain chip
 * - condition           → "Condition" domain chip
 * - paymentStatus       → "Payment" domain chip
 * - deliveryStatus      → "Delivery" domain chip
 * - exceptionStatus     → "Exception" domain chip (ALWAYS rendered,
 *                         including NONE → its friendly label "None")
 * - recipientName + deliveryCity / deliveryDistrict → Recipient row
 * - description         → Contents row
 * - billableWeightKg ?? declaredWeightKg → Weight row
 * - codAmountPaisa      → COD row (via formatPaisa)
 *
 * The five domain chips render in the FIXED DS §4 order —
 * Operational · Condition · Payment · Delivery · Exception — each a
 * small ink-2 domain label plus the shared StatusBadge at compact
 * density, so status text is always the friendly dictionary label,
 * never the raw enum.
 */
export interface PackageSummary {
  trackingId: string;
  recipientName: string;
  deliveryCity: string;
  deliveryDistrict: string;
  description: string;
  billableWeightKg: string | null;
  declaredWeightKg: string;
  codAmountPaisa: string;
  operationalStatus: string;
  condition: string;
  paymentStatus: string;
  deliveryStatus: string;
  exceptionStatus: string;
}

const DOMAIN_CHIPS: ReadonlyArray<{
  label: string;
  domain: StatusDomain;
  pick: (pkg: PackageSummary) => string;
}> = [
  { label: "Operational", domain: "operational", pick: (pkg) => pkg.operationalStatus },
  { label: "Condition", domain: "condition", pick: (pkg) => pkg.condition },
  { label: "Payment", domain: "payment", pick: (pkg) => pkg.paymentStatus },
  { label: "Delivery", domain: "delivery", pick: (pkg) => pkg.deliveryStatus },
  { label: "Exception", domain: "exception", pick: (pkg) => pkg.exceptionStatus },
];

export function PackageSummaryCard({ pkg }: { pkg: PackageSummary }) {
  const details: { label: string; value: React.ReactNode }[] = [
    { label: "Recipient", value: `${pkg.recipientName} — ${pkg.deliveryCity}, ${pkg.deliveryDistrict}` },
    { label: "Contents", value: pkg.description },
    {
      label: "Weight",
      value: (
        <span className="tabular-nums">
          {pkg.billableWeightKg ?? pkg.declaredWeightKg}&nbsp;kg
        </span>
      ),
    },
    { label: "COD", value: <span className="tabular-nums">{formatPaisa(pkg.codAmountPaisa)}</span> },
  ];
  return (
    <article className="rounded-xl bg-surface-2/60 p-4">
      <p className="text-[13px] font-medium text-ink-2">
        Tracking ID{" "}
        <span className={`${TD_ID_CLASS} ml-1 text-[14px] font-semibold text-ink`}>
          {pkg.trackingId}
        </span>
      </p>
      <dl className="mt-3 grid gap-x-8 gap-y-2.5 sm:grid-cols-2">
        {DOMAIN_CHIPS.map((chip) => (
          <div key={chip.domain} className="flex items-center justify-between gap-3 sm:justify-start">
            <dt className="w-28 shrink-0 text-[13px] font-medium text-ink-2">
              {chip.label === "Operational" ? "Operational status" : chip.label}
            </dt>
            <dd>
              <StatusBadge domain={chip.domain} status={chip.pick(pkg)} />
            </dd>
          </div>
        ))}
        {details.map((row) => (
          <div key={row.label} className="flex items-baseline gap-3">
            <dt className="w-28 shrink-0 text-[13px] font-medium text-ink-2">{row.label}</dt>
            <dd className="min-w-0 text-[14px] font-medium text-ink">{row.value}</dd>
          </div>
        ))}
      </dl>
    </article>
  );
}
