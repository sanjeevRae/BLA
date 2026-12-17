import Link from "next/link";
import type { ReactNode } from "react";
import { NavIcon } from "@/components/layout/icons";
import type { NavIconName } from "@/lib/navigation/registry";

export function Hero({ art, title, value, detail, children }: {
  art: "truck" | "courier" | "stock" | "warehouse";
  title: string;
  value: string;
  detail: string;
  children?: ReactNode;
}) {
  return <div className="mh-hero" data-art={art}>
    <div className="mh-photo" aria-hidden="true" />
    <div className="mh-copy">
    <span>{title}</span>
    <strong>{value}</strong>
    <p>{detail}</p>
    {children}
    </div>
  </div>;
}

export function Shortcuts({ links }: {
  links: [NavIconName, string, string][];
}) {
  return <div className="mh-links">
    {links.map(([icon, label, href]) => (
      <Link key={label} href={href} prefetch={false}>
        <NavIcon name={icon} />{label}
      </Link>
    ))}
  </div>;
}

export function Highlight({ icon, title, detail, href, badge }: {
  icon: NavIconName; title: string; detail: string; href: string; badge?: string;
}) {
  return <Link href={href} prefetch={false} className="mh-row">
    <NavIcon name={icon}/>
    <span><strong>{title}</strong><small>{detail}</small></span>
    {badge && <em>{badge.replaceAll("_"," ").toLowerCase()}</em>}
    <b aria-hidden="true">›</b>
  </Link>;
}

// Only show proportional progress when a real denominator is available.
export function ProgressRing({ done, total }: { done: number; total: number }) {
  if (total <= 0) return null;
  const percent = Math.min(100, Math.max(0, Math.round(100 * done / total)));
  return (
    <div className="mh-ring" aria-hidden="true">
      <svg viewBox="0 0 80 80" fill="none" strokeWidth="8">
        <circle cx="40" cy="40" r="35" stroke="var(--wash)" />
        {percent > 0 && <circle cx="40" cy="40" r="35" stroke="var(--mint)" strokeLinecap="round"
          pathLength="100" strokeDasharray={percent + " 100"} transform="rotate(-90 40 40)" />}
      </svg>
      <span>{percent}%</span>
    </div>
  );
}

export function Metrics({ items }: {
  items: [NavIconName, string, number, string][];
}) {
  return <div className="mh-metrics">
    {items.map(([icon, label, count, hint]) => (
      <div key={label}>
        <span><NavIcon name={icon} />{label}</span>
        <strong>{count.toLocaleString("en-IN")}</strong>
        <small>{hint}</small>
      </div>
    ))}
  </div>;
}
