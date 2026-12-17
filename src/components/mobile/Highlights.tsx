import Link from "next/link";
import type { ReactNode } from "react";
import { NavIcon } from "@/components/layout/icons";
import type { NavIconName } from "@/lib/navigation/registry";

export function Hero({ art, title, value, detail, children }: {
  art: "truck" | "rider" | "parcels" | "scanner";
  title: string;
  value: string;
  detail: string;
  children?: ReactNode;
}) {
  return <div className="mh-hero" data-art={art}>
    <span>{title}</span>
    <strong>{value}</strong>
    <p>{detail}</p>
    {children}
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
    <svg aria-hidden="true" viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="m8 5 5 5-5 5"/>
    </svg>
  </Link>;
}
