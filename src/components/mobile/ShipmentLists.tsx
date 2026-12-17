"use client";

import { useState, type ReactNode } from "react";

// Switch the two recent lists already authorised by the customer home model.
// The full package history stays available further down the page.
export function ShipmentLists({ active, delivered }: { active: ReactNode[]; delivered: ReactNode[] }) {
  const [complete, setComplete] = useState(false);
  const items = complete ? delivered : active;

  return (
    <div className="mh-shipments">
      <div role="group" aria-label="Recent shipments">
        <button type="button" aria-pressed={!complete} onClick={() => setComplete(false)}>Active</button>
        <button type="button" aria-pressed={complete} onClick={() => setComplete(true)}>Delivered</button>
      </div>
      <div aria-live="polite">
        {items.length ? items : <p>{complete ? "No recent deliveries" : "No shipments in progress"}</p>}
      </div>
    </div>
  );
}
