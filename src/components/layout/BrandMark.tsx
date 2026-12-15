/**
 * Shared brand mark + wordmark (V4 reference).
 *
 * One mark, used identically in the sidebar (ShellFrame) and on
 * the login split panel: a rounded-square indigo→violet gradient
 * containing the letter "B" in semibold white, followed by the
 * stacked wordmark "BLA Logistics" (semibold) over the small
 * "ENTERPRISE" caption in a bordered chip.
 *
 * The component renders a fragment (no wrapper element) so callers
 * control layout — ShellFrame's <Link> is already a flex row, and
 * the login panel wraps it in its own flex row.
 *
 * Variants:
 * - `tone="light"`: white sidebar / light surfaces — wordmark ink.
 * - `tone="dark"` (default): dark surfaces (login left panel) —
 *   wordmark white.
 * - `markSize`: 32 (sidebar, default) or 40 (login).
 * - `showWordmark`: false renders the mark alone (collapsed rail).
 */
export interface BrandMarkProps {
  markSize?: 32 | 40;
  showWordmark?: boolean;
  tone?: "dark" | "light";
}

export function BrandMark({
  markSize = 32,
  showWordmark = true,
  tone = "dark",
}: BrandMarkProps) {
  const isLarge = markSize === 40;

  const markClassName = isLarge
    ? "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-primary to-[#7c3aed] text-[19px] font-semibold text-white shadow-card"
    : "flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px] bg-gradient-to-br from-primary to-[#7c3aed] text-[15px] font-semibold text-white shadow-card";

  const wordmarkClassName =
    tone === "dark"
      ? "truncate text-[16px] font-bold leading-tight text-white"
      : "truncate text-[16px] font-bold leading-tight text-ink";
  const captionClassName =
    tone === "dark"
      ? "mt-0.5 inline-block rounded border border-white/25 px-1 py-px text-[9px] font-semibold uppercase tracking-[0.18em] text-white/80"
      : "mt-0.5 inline-block rounded border border-border bg-surface-2 px-1 py-px text-[9px] font-semibold uppercase tracking-[0.18em] text-ink-2";

  return (
    <>
      <span className={markClassName}>B</span>
      {showWordmark ? (
        <span className="min-w-0 leading-none">
          <span className={wordmarkClassName}>BLA Logistics</span>
          <span className={captionClassName}>Enterprise</span>
        </span>
      ) : null}
    </>
  );
}
