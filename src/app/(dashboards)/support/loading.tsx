import { Skeleton, SkeletonRows } from "@/components/ui/states";

/** Instant navigation skeleton (V4 light indigo): KPI cards + rows
 *  while the section's data loads from the far-away database. */
export default function Loading() {
  return (
    <div aria-busy="true" aria-label="Loading page" className="flex flex-col gap-4">
      <div>
        <Skeleton className="h-4 w-40" />
        <Skeleton className="mt-2 h-8 w-64 max-w-full" />
        <Skeleton className="mt-2 h-4 w-96 max-w-full" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="rounded-2xl border border-border bg-card p-5 shadow-card">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="mt-3 h-8 w-20" />
            <Skeleton className="mt-3 h-4 w-32" />
          </div>
        ))}
      </div>
      <div className="rounded-2xl border border-border bg-card p-5 shadow-card">
        <SkeletonRows rows={6} />
      </div>
    </div>
  );
}
