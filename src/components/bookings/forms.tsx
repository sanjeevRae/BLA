"use client";

import { rupeesToPaisaString } from "@/lib/rupees";

import { NepalAddress, emptyAddress } from "./NepalAddress";
import type { NepalLocalLevel } from "@prisma/client";
import { unknownOutcome } from "@/components/mobile/requestFailure";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";

import type { LatLng } from "@/lib/maps/coordinates";

/** Delivery-pin picker (Leaflet needs the DOM — client only). */
const LocationPicker = dynamic(
  () => import("@/components/maps/LocationPicker"),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-[260px] items-center justify-center rounded-lg border border-border bg-card text-[13px] text-ink-2">
        Loading map…
      </div>
    ),
  },
);

import {
  approveBookingAction,
  cancelBookingAction,
  createBookingAction,
  estimateBookingAction,
  findCounterVendorsAction,
  rejectBookingAction,
  updateBookingAction,
} from "@/server/actions/bookings";
import {
  ErrorBox,
  dangerButtonClass,
  inputClass,
  labelClass,
  primaryButtonClass,
  subtleButtonClass,
} from "@/components/warehouses/ui";
import { formatPaisa } from "./ui";
import type { BookingView } from "@/server/services/bookings";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className={labelClass}>{label}</span>
      {children}
    </label>
  );
}

interface ItemDraft {
  description: string;
  quantity: number;
  weightKg: number;
  unitPrice: string;
  lengthCm: string;
  widthCm: string;
  heightCm: string;
  isFragile: boolean;
}

const EMPTY_ITEM: ItemDraft = {
  description: "",
  quantity: 1,
  weightKg: 1,
  unitPrice: "",
  lengthCm: "",
  widthCm: "",
  heightCm: "",
  isFragile: false,
};

export interface BookingCreateOptions {
  mode: "vendor" | "staff";
  basePath: string;
  levels: NepalLocalLevel[];
  warehouses: { id: string; code: string; name: string; city: string; district: string }[];
  services: { id: string; code: string; name: string }[];
  homeId?: string;
  vendors?: { id: string; businessName: string }[];
  vendorAddresses?: {
    id: string;
    addressLine1: string;
    city: string;
    district: string;
    isApproved: boolean;
  }[];
}

// The key contains only routing and weight inputs. Typing a name or
// changing a description never sends customer information to the estimate.
function useEstimate(key: string | null) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    attempt: number;
    value: Awaited<ReturnType<typeof estimateBookingAction>>;
  } | null>(null);
  useEffect(() => {
    if (!key || document.documentElement.dataset.blaInterrupted) return;
    let current = true;
    const timer = window.setTimeout(async () => {
      if (document.documentElement.dataset.blaInterrupted) return;
      const value = await estimateBookingAction(JSON.parse(key)).catch(() => ({
        success: false as const, error: "Fee unavailable. Check your connection.",
      }));
      if (current) setResult({ key, attempt, value });
    }, 650);
    return () => { current = false; window.clearTimeout(timer); };
  }, [key, attempt]);
  useEffect(() => {
    function resume() { setAttempt(n => n + 1); }
    window.addEventListener("bla:resume", resume);
    return () => window.removeEventListener("bla:resume", resume);
  }, []);
  return {
    value: result?.key === key && result.attempt === attempt ? result.value : null,
    refresh: () => setAttempt(n => n + 1),
  };
}

export function BookingCreateForm(options: BookingCreateOptions) {
  const router = useRouter();
  // One idempotency key per form session: a double-click or a retry
  // after a lost response returns the original booking instead of
  // creating a duplicate.
  const idempotencyKeyRef = useRef<string>(crypto.randomUUID());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pickupMethod, setPickupMethod] = useState<"RIDER_PICKUP" | "WAREHOUSE_DROPOFF">(
    options.mode === "vendor" && options.vendorAddresses?.some(a => a.isApproved) ? "RIDER_PICKUP" : "WAREHOUSE_DROPOFF",
  );
  const [vendors, setVendors] = useState(options.vendors ?? []);
  const [search, setSearch] = useState("");
  const [searching, setSearching] = useState(false);
  const [address, setAddress] = useState(emptyAddress);
  const home = options.warehouses.find(w => w.id === options.homeId);
  const [vendorId, setVendorId] = useState<string>("");
  const [items, setItems] = useState<ItemDraft[]>([{ ...EMPTY_ITEM }]);
  // Optional delivery pin (B on the live map). Null = not set; the
  // board then honestly shows "delivery location not set".
  const [deliveryPin, setDeliveryPin] = useState<LatLng | null>(null);

  const [originId, setOriginId] = useState(home?.id ?? "");
  const [addressId, setAddressId] = useState(options.vendorAddresses?.find(a => a.isApproved)?.id ?? "");
  const [serviceCode, setServiceCode] = useState(
    options.services.find(s => s.code === "STANDARD")?.code ?? options.services[0]?.code ?? "",
  );
  const pickup = {
    method: pickupMethod,
    vendorAddressId: pickupMethod === "RIDER_PICKUP" ? addressId || null : null,
    originWarehouseId: pickupMethod === "WAREHOUSE_DROPOFF" ? originId || null : null,
  };
  const estimateKey = address.localLevelId && serviceCode && (pickup.vendorAddressId || pickup.originWarehouseId)
    && items.every(item => item.quantity > 0 && item.weightKg > 0)
    ? JSON.stringify({
        pickup, localLevelId: address.localLevelId, shippingServiceCode: serviceCode,
        items: items.map(item => ({
          quantity: item.quantity, weightKg: item.weightKg,
          lengthCm: item.lengthCm ? Number(item.lengthCm) : null,
          widthCm: item.widthCm ? Number(item.widthCm) : null,
          heightCm: item.heightCm ? Number(item.heightCm) : null,
        })),
      }) : null;
  const { value: estimate, refresh } = useEstimate(estimateKey);

  function updateItem(index: number, patch: Partial<ItemDraft>) {
    setItems((current) => current.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || (estimateKey && !estimate?.success)) return;
    setBusy(true);
    setError(null);
    const form = new FormData(event.currentTarget);
    const cod = rupeesToPaisaString(String(form.get("codRupees") || "0"));
    if (cod === null || items.some(i => i.unitPrice && rupeesToPaisaString(i.unitPrice) === null)) {
      setBusy(false);
      setError("Use NPR amounts with up to two decimal places.");
      return;
    }
    const senderName = String(form.get("senderName") ?? "");
    const result = await createBookingAction({
      idempotencyKey: idempotencyKeyRef.current,
      vendorId: options.mode === "staff" && vendorId ? vendorId : null,
      sender:
        options.mode === "staff" && !vendorId
          ? {
              name: senderName,
              phone: String(form.get("senderPhone") ?? ""),
              email: String(form.get("senderEmail") ?? "") || null,
            }
          : null,
      recipient: {
        name: String(form.get("recipientName") ?? ""),
        phone: String(form.get("recipientPhone") ?? ""),
        altPhone: String(form.get("recipientAltPhone") ?? "") || null,
        email: String(form.get("recipientEmail") ?? "") || null,
        addressLine: String(form.get("recipientAddress") ?? ""),
        city: address.recipientCity,
        district: address.recipientDistrict,
        province: address.recipientProvince,
        municipality: address.recipientMunicipality,
        localLevelId: address.localLevelId,
        wardNumber: address.recipientWard,
        landmark: String(form.get("recipientLandmark") ?? "") || null,
        deliveryLatitude: deliveryPin?.latitude ?? null,
        deliveryLongitude: deliveryPin?.longitude ?? null,
      },
      pickup,
      shippingServiceCode: serviceCode,
      expectedFeePaisa: estimate?.success ? estimate.data.feePaisa : undefined,
      paymentMethod: "CASH",
      codAmountPaisa: cod,
      deliveryInstructions: String(form.get("deliveryInstructions") ?? "") || null,
      notes: String(form.get("notes") ?? "") || null,
      items: items.map((item) => ({
        description: item.description,
        quantity: item.quantity,
        weightKg: item.weightKg,
        unitPricePaisa: item.unitPrice ? rupeesToPaisaString(item.unitPrice)! : null,
        lengthCm: item.lengthCm ? Number(item.lengthCm) : null,
        widthCm: item.widthCm ? Number(item.widthCm) : null,
        heightCm: item.heightCm ? Number(item.heightCm) : null,
        category: "PACKAGE" as const,
        isFragile: item.isFragile,
      })),
    }).catch(() => ({
      success: false as const,
      error: "Connection interrupted. Check bookings, then retry this same form if missing.",
    }));
    if (!result.success) {
      setBusy(false);
      setError(result.error);
      return;
    }
    router.replace(`${options.basePath}/bookings/${result.data.id}`);
  }

  return (
    <form data-booking-draft method="post" onSubmit={onSubmit} className="booking-fields grid gap-6">
      {options.mode === "staff" ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Find a vendor from any branch">
            <div className="flex gap-2">
              <input className={inputClass} value={search} placeholder="Name or full phone"
                onChange={e => setSearch(e.target.value)} />
              <button type="button" className={subtleButtonClass} disabled={searching || search.trim().length < 2}
                onClick={async () => {
                  setSearching(true);
                  const result = await findCounterVendorsAction(search).catch(unknownOutcome);
                  setSearching(false);
                  if (!result.success) return setError(result.error);
                  setVendors(result.data);
                  setVendorId("");
                  setError(result.data.length ? null : "No approved vendor found.");
                }}>{searching ? "Searching…" : "Search"}</button>
            </div>
          </Field>
          <Field label="Sender">
            <select
              className={inputClass}
              value={vendorId}
              onChange={(e) => setVendorId(e.target.value)}
            >
              <option value="">Walk-in sender</option>
              {vendors.map((vendor) => (
                <option key={vendor.id} value={vendor.id}>
                  {vendor.businessName}
                </option>
              ))}
            </select>
          </Field>
          {!vendorId ? (
            <>
              <Field label="Sender name">
                <input name="senderName" required className={inputClass} />
              </Field>
              <Field label="Sender phone">
                <input name="senderPhone" type="tel" required className={inputClass} />
              </Field>
              <Field label="Sender email">
                <input name="senderEmail" type="email" className={inputClass} />
              </Field>
            </>
          ) : null}
        </div>
      ) : null}

      <fieldset className="grid gap-4">
        <legend className="text-[11px] font-semibold uppercase tracking-[0.14em] text-slate2">
          Recipient
        </legend>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Recipient name">
            <input name="recipientName" required className={inputClass} />
          </Field>
          <Field label="Recipient phone">
            <input name="recipientPhone" type="tel" required className={inputClass} />
          </Field>
          <Field label="Alternate phone">
            <input name="recipientAltPhone" type="tel" className={inputClass} />
          </Field>
          <Field label="Recipient email">
            <input name="recipientEmail" type="email" className={inputClass} />
          </Field>
          <Field label="Delivery address">
            <input name="recipientAddress" required className={inputClass} />
          </Field>
          <NepalAddress levels={options.levels} value={address} onChange={next => {
            setAddress(next);
            setDeliveryPin(null);
          }} />
          <Field label="Landmark">
            <input name="recipientLandmark" className={inputClass} />
          </Field>
        </div>
        <div className="grid gap-2">
          <span className={labelClass}>
            Delivery pin (optional)
          </span>
          <LocationPicker
            addressKey={[address.recipientProvince, address.recipientDistrict, address.localLevelId, address.recipientWard].join(":")}
            label="Delivery location"
            value={deliveryPin}
            onChange={setDeliveryPin}
            pinLabel="B"
            pinVariant="b"
          />
          <p className="text-[12px] text-ink-2">
            Tap the delivery point or skip if unsure. Choose “Use my location” only if you’re there.
          </p>
        </div>
      </fieldset>

      <fieldset className="grid gap-4">
        <legend className="text-[11px] font-semibold uppercase tracking-[0.14em] text-slate2">
          Pickup & service
        </legend>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Pickup method">
            <select
              className={inputClass}
              value={pickupMethod}
              onChange={(e) => setPickupMethod(e.target.value as typeof pickupMethod)}
            >
              {options.mode === "vendor" && options.vendorAddresses?.some(a => a.isApproved) ?
                <option value="RIDER_PICKUP">Rider pickup{home ? ` · ${home.name}` : ""}</option> : null}
              <option value="WAREHOUSE_DROPOFF">Warehouse drop-off</option>
            </select>
          </Field>
          {pickupMethod === "RIDER_PICKUP" ? (
            <Field label="Pickup address (approved)">
              <select name="vendorAddressId" className={inputClass} required value={addressId} onChange={e => setAddressId(e.target.value)}>
                {(options.vendorAddresses ?? [])
                  .filter((a) => a.isApproved)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.addressLine1}, {a.city} ({a.district})
                    </option>
                  ))}
              </select>
            </Field>
          ) : (
            <Field label="Drop-off warehouse">
              <select name="originWarehouseId" className={inputClass} required value={originId} onChange={e => setOriginId(e.target.value)}>
                <option value="">Select the counter receiving the parcel</option>
                {options.warehouses.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.code} — {w.name} ({w.district})
                  </option>
                ))}
              </select>
            </Field>
          )}
          <Field label="Shipping service">
            <select name="serviceCode" className={inputClass} required value={serviceCode} onChange={e => setServiceCode(e.target.value)}>
              {options.services.map((s) => (
                <option key={s.id} value={s.code}>
                  {s.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Cash on delivery (NPR, 0 = none)">
            <input name="codRupees" type="number" min="0" step="0.01" defaultValue="0" className={inputClass} />
          </Field>
          <Field label="Delivery instructions">
            <input name="deliveryInstructions" className={inputClass} />
          </Field>
          <Field label="Notes">
            <input name="notes" className={inputClass} />
          </Field>
        </div>
      </fieldset>

      <fieldset className="grid gap-4">
        <legend className="text-[11px] font-semibold uppercase tracking-[0.14em] text-slate2">
          Items — one package is generated per unit
        </legend>
        {items.map((item, index) => (
          <div key={index} className="grid gap-3 rounded-md border border-line p-3 sm:grid-cols-3">
            <Field label="Description">
              <input
                required
                className={inputClass}
                value={item.description}
                onChange={(e) => updateItem(index, { description: e.target.value })}
              />
            </Field>
            <Field label="Quantity (parcels)">
              <input
                type="number"
                min={1}
                max={200}
                required
                className={inputClass}
                value={item.quantity}
                onChange={(e) => updateItem(index, { quantity: Number(e.target.value) })}
              />
            </Field>
            <Field label="Weight per parcel (kg)">
              <input
                type="number"
                min={0.01}
                step={0.01}
                required
                className={inputClass}
                value={item.weightKg}
                onChange={(e) => updateItem(index, { weightKg: Number(e.target.value) })}
              />
            </Field>
            <Field label="Declared value per parcel (NPR)">
              <input
                type="number"
                min={0}
                step={0.01}
                className={inputClass}
                value={item.unitPrice}
                onChange={(e) => updateItem(index, { unitPrice: e.target.value })}
              />
            </Field>
            <Field label="Dimensions L×W×H (cm, optional)">
              <span className="flex gap-1">
                <input
                  type="number"
                  min={0}
                  placeholder="L"
                  className={inputClass}
                  value={item.lengthCm}
                  onChange={(e) => updateItem(index, { lengthCm: e.target.value })}
                />
                <input
                  type="number"
                  min={0}
                  placeholder="W"
                  className={inputClass}
                  value={item.widthCm}
                  onChange={(e) => updateItem(index, { widthCm: e.target.value })}
                />
                <input
                  type="number"
                  min={0}
                  placeholder="H"
                  className={inputClass}
                  value={item.heightCm}
                  onChange={(e) => updateItem(index, { heightCm: e.target.value })}
                />
              </span>
            </Field>
            <label className="flex items-center gap-2 text-[13px] text-ink">
              <input
                type="checkbox"
                checked={item.isFragile}
                onChange={(e) => updateItem(index, { isFragile: e.target.checked })}
              />
              Fragile
            </label>
            {items.length > 1 ? (
              <button
                type="button"
                className={dangerButtonClass}
                onClick={() => setItems((current) => current.filter((_, i) => i !== index))}
              >
                Remove item
              </button>
            ) : null}
          </div>
        ))}
        <button
          type="button"
          className={subtleButtonClass}
          onClick={() => setItems((current) => [...current, { ...EMPTY_ITEM }])}
        >
          Add item
        </button>
      </fieldset>

      <div aria-live="polite" className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-surface-2 p-4 text-sm">
        <div>
          <div className="font-semibold text-ink">Shipping fee</div>
          {!estimateKey ? <p>Choose the destination, pickup and service.</p>
            : !estimate ? <p role="status">Checking fee…</p>
            : estimate.success ? <>
              <p className="text-lg font-semibold tabular-nums">{formatPaisa(estimate.data.feePaisa)}</p>
              <p>{estimate.data.billableKg} kg billable · COD separate</p>
              {estimate.data.needsRouting && <p className="text-amber-800">Dispatch must assign the route.</p>}
            </> : <p>{estimate.error}</p>}
        </div>
        {estimate && <button type="button" disabled={busy} className={subtleButtonClass}
          onClick={refresh}>Refresh fee</button>}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button type="submit" aria-busy={busy} disabled={busy || (!!estimateKey && !estimate?.success)} className={primaryButtonClass}>
          {busy ? "Creating booking…" : "Create booking"}
        </button>
        {error ? <ErrorBox message={error} /> : null}
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Detail-page controls
// ---------------------------------------------------------------------------

export function BookingApprovalControls({ booking, allowReject = true }: { booking: BookingView; allowReject?: boolean }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");

  async function run(action: "approve" | "reject") {
    if (busy) return;
    setBusy(true);
    setError(null);
    const result =
      await (action === "approve"
        ? approveBookingAction(booking.id)
        : rejectBookingAction(booking.id, reason || "Rejected by reviewer")).catch(unknownOutcome);
    setBusy(false);
    if (!result.success) setError(result.error);
    else router.refresh();
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" disabled={busy} className={primaryButtonClass} onClick={() => run("approve")}>
        Approve booking
      </button>
      {allowReject && <>
      <input
        className={inputClass}
        style={{ maxWidth: 260 }}
        placeholder="Rejection reason"
        aria-label="Rejection reason"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      <button type="button" disabled={busy} className={dangerButtonClass} onClick={() => run("reject")}>
        Reject
      </button>
      </>}
      {error ? <ErrorBox message={error} /> : null}
    </div>
  );
}

export function BookingCancelControl({ booking }: { booking: BookingView }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  return (
    <form
      method="post"
      className="flex flex-wrap items-center gap-2"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        setError(null);
        const result = await cancelBookingAction(booking.id, reason || "Cancelled").catch(unknownOutcome);
        setBusy(false);
        if (!result.success) setError(result.error);
        else router.refresh();
      }}
    >
      <input
        className={inputClass}
        style={{ maxWidth: 260 }}
        placeholder="Cancellation reason"
        aria-label="Cancellation reason"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
      />
      <button type="submit" disabled={busy} className={dangerButtonClass}>
        Cancel booking
      </button>
      {error ? <ErrorBox message={error} /> : null}
    </form>
  );
}

export function BookingUpdateForm({ booking }: { booking: BookingView }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Delivery pin correction. Coordinates are deliberately not part
  // of BookingView (customer/vendor surfaces share it), so the
  // picker starts empty: untouched = keep the current pin, picking
  // = set/replace it, "Clear pin" after picking = remove it.
  const [deliveryPin, setDeliveryPin] = useState<LatLng | null>(null);
  const [pinTouched, setPinTouched] = useState(false);
  const firstPackage = booking.shipments[0]?.packages[0];
  return (
    <form
      method="post"
      className="grid gap-3 sm:grid-cols-2"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        setError(null);
        const form = new FormData(event.currentTarget);
        const result = await updateBookingAction(booking.id, {
          recipientName: String(form.get("recipientName") ?? ""),
          recipientPhone: String(form.get("recipientPhone") ?? ""),
          deliveryAddress: String(form.get("deliveryAddress") ?? ""),
          deliveryCity: String(form.get("deliveryCity") ?? ""),
          landmark: String(form.get("landmark") ?? "") || null,
          ...(pinTouched
            ? {
                deliveryLatitude: deliveryPin?.latitude ?? null,
                deliveryLongitude: deliveryPin?.longitude ?? null,
              }
            : {}),
          deliveryInstructions: String(form.get("deliveryInstructions") ?? "") || null,
        }).catch(unknownOutcome);
        setBusy(false);
        if (!result.success) setError(result.error);
        else router.refresh();
      }}
    >
      <Field label="Recipient name">
        <input name="recipientName" required defaultValue={firstPackage?.recipientName ?? ""} className={inputClass} />
      </Field>
      <Field label="Recipient phone">
        <input name="recipientPhone" type="tel" required defaultValue={firstPackage?.recipientPhone ?? ""} className={inputClass} />
      </Field>
      <Field label="Delivery address">
        <input name="deliveryAddress" required defaultValue={firstPackage?.deliveryAddress ?? ""} className={inputClass} />
      </Field>
      <Field label="Delivery city">
        <input name="deliveryCity" required readOnly={!!firstPackage?.deliveryLocalLevelId} defaultValue={firstPackage?.deliveryCity ?? ""} className={inputClass} />
      </Field>
      <Field label="Landmark">
        <input name="landmark" defaultValue={firstPackage?.landmark ?? ""} className={inputClass} />
      </Field>
      <Field label="Delivery instructions">
        <input name="deliveryInstructions" defaultValue={booking.deliveryInstructions ?? ""} className={inputClass} />
      </Field>
      <div className="sm:col-span-2 grid gap-2">
        <span className={labelClass}>
          Delivery location pin (optional — B on the live map)
        </span>
        <LocationPicker
          label="Delivery location"
          value={deliveryPin}
          onChange={(pin) => {
            setDeliveryPin(pin);
            setPinTouched(true);
          }}
          pinLabel="B"
          pinVariant="b"
        />
        <p className="text-[12px] text-ink-2">
          Tap to move the pin, or leave it unchanged.
        </p>
      </div>
      <div className="sm:col-span-2 flex items-center gap-3">
        <button type="submit" aria-busy={busy} disabled={busy} className={subtleButtonClass}>
          {busy ? "Saving…" : "Save corrections"}
        </button>
        {error ? <ErrorBox message={error} /> : null}
      </div>
    </form>
  );
}
