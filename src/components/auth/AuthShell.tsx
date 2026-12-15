import type { ReactNode } from "react";

import { BrandMark } from "@/components/layout/BrandMark";

/**
 * V4 split auth layout shared by the public account pages
 * (forgot/reset password): deep indigo gradient panel with the brand
 * mark on the left, white form card on the right — identical
 * treatment to the login page. On mobile the panel collapses to a
 * top band.
 */
export function AuthShell({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle: string;
  children: ReactNode;
}) {
  return (
    <main className="flex min-h-screen flex-col bg-page lg:flex-row">
      <section
        aria-label="BLA Logistics"
        className="flex w-full shrink-0 flex-col justify-center bg-gradient-to-br from-[#312e81] via-primary-dark to-[#5b21b6] px-6 py-8 text-white lg:w-[42%] lg:max-w-[520px] lg:px-10 lg:py-12"
      >
        <div className="mx-auto w-full max-w-[380px] lg:mx-0">
          <div className="flex items-center gap-3">
            <BrandMark markSize={40} />
          </div>
          <p className="mt-4 text-[14px] leading-relaxed text-indigo-100 lg:mt-6">
            Delivery operations platform
          </p>
        </div>
      </section>
      <section className="flex flex-1 items-center justify-center bg-card px-4 py-10 sm:px-6">
        <div className="w-full max-w-[380px]">
          <div className="mb-5">
            <h1 className="text-[22px] font-semibold leading-tight text-ink">{title}</h1>
            <p className="mt-1 text-[13px] text-ink-2">{subtitle}</p>
          </div>
          <div className="rounded-2xl border border-border bg-card p-6 shadow-card">
            {children}
          </div>
        </div>
      </section>
    </main>
  );
}
