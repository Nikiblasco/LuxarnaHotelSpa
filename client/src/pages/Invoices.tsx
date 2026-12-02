import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
} from "react";
import { useQuery } from "@tanstack/react-query";
import type { Room } from "@shared/schema";
import "./invoices.css";

/* ------------------------------------------------------------------ *
 *  Private folio desk — /nikiblasco
 *  Self-contained: no server changes, no shared styles.
 *  All classes are prefixed with "lx-" (see invoices.css).
 * ------------------------------------------------------------------ */

/** SHA-256 of the access password (the plain password is never stored). */
const ACCESS_HASH =
  "bd9a21c218d5948faa87bc3b102bf751753d94929b2c5d948543572e939901eb";
const UNLOCK_KEY = "lx-folio-unlocked";
const SEQ_PREFIX = "lx-folio-seq-";

/* Price tables (copied here on purpose; do not import from Admin/server). */
const RATE_CUTOVER = "2026-11-17";
const OLD_RATES: Record<string, number> = {
  "206": 45000, "204": 35000,
  "101": 25000, "102": 25000, "201": 25000, "202": 25000, "203": 25000, "205": 25000,
  "103": 18000,
};
const CURRENT_RATES: Record<string, number> = {
  "206": 50000, "204": 40000,
  "101": 30000, "102": 30000, "201": 30000, "202": 30000, "203": 30000, "205": 30000,
  "103": 25000,
};
const DEFAULT_RATE = 30000;

const PAYMENT_METHODS = ["", "Cash", "POS", "Bank Transfer", "Paystack"] as const;
type PaymentMethod = (typeof PAYMENT_METHODS)[number];

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const DAY_MS = 86_400_000;

/* ----------------------------- helpers ----------------------------- */

function todayISO(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate(),
  ).padStart(2, "0")}`;
}

/** "2026-12-07" → UTC midnight timestamp (null if not a real date). */
function isoToUTC(iso: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const t = Date.UTC(y, mo - 1, d);
  const check = new Date(t);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    return null;
  }
  return t;
}

/** "2026-11-14" → "14 November 2026" */
function formatDate(iso: string): string {
  const t = isoToUTC(iso);
  if (t === null) return "";
  const d = new Date(t);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** Accepts "760,000", "760000.50", "₦ 40,000". Returns null if empty, NaN if malformed. */
function parseAmount(raw: string): number | null {
  const t = raw.replace(/[\s,₦]/g, "");
  if (!t) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return Number.NaN;
  return Number(t);
}

const numFmt = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const plainFmt = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

const money = (n: number) => `₦${numFmt.format(n)}`;
const num = (n: number) => numFmt.format(n);

function rateFor(roomId: string, checkIn: string): number {
  const table = checkIn && checkIn < RATE_CUTOVER ? OLD_RATES : CURRENT_RATES;
  return table[roomId] ?? DEFAULT_RATE;
}

function nextReceiptNo(issueISO: string): string {
  const ymd = issueISO.replace(/-/g, "");
  let n = 1;
  try {
    const key = SEQ_PREFIX + ymd;
    n = (parseInt(localStorage.getItem(key) ?? "0", 10) || 0) + 1;
    localStorage.setItem(key, String(n));
  } catch {
    n = Math.floor(Date.now() / 1000) % 90 + 10; // storage blocked: still unique-ish
  }
  return `LUX-INV-${ymd}-${String(n).padStart(2, "0")}`;
}

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function readUnlocked(): boolean {
  try {
    return sessionStorage.getItem(UNLOCK_KEY) === "1";
  } catch {
    return false;
  }
}

/* ------------------------------ types ------------------------------ */

type FormState = {
  name: string;
  address: string;
  roomId: string;
  checkIn: string;
  checkOut: string;
  rate: string;
  paid: string;
  paymentDate: string;
  discount: string;
  method: PaymentMethod;
};
type FieldKey = keyof FormState;

const REQUIRED: { key: FieldKey; label: string }[] = [
  { key: "name", label: "Guest name" },
  { key: "address", label: "Guest address" },
  { key: "roomId", label: "Room" },
  { key: "checkIn", label: "Check-in date" },
  { key: "checkOut", label: "Check-out date" },
  { key: "rate", label: "Nightly rate" },
  { key: "paid", label: "Amount paid" },
  { key: "paymentDate", label: "Payment date" },
];

const emptyForm = (): FormState => ({
  name: "",
  address: "",
  roomId: "",
  checkIn: "",
  checkOut: "",
  rate: "",
  paid: "",
  paymentDate: todayISO(),
  discount: "",
  method: "",
});

type Issued = { receiptNo: string; issueDate: string };

/* ============================== page =============================== */

export default function Invoices() {
  const [unlocked, setUnlocked] = useState<boolean>(readUnlocked);

  // Private page: own title, ask search engines not to index it.
  useEffect(() => {
    const prevTitle = document.title;
    document.title = "Folio Desk · Luxarna";
    const meta = document.createElement("meta");
    meta.name = "robots";
    meta.content = "noindex, nofollow";
    document.head.appendChild(meta);
    // Page-only fonts, loaded here so the site's global CSS stays untouched.
    const fonts = document.createElement("link");
    fonts.rel = "stylesheet";
    fonts.href =
      "https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,500;0,600;0,700;1,600&family=Manrope:wght@400;500;600;700;800&display=swap";
    document.head.appendChild(fonts);
    return () => {
      document.title = prevTitle;
      meta.remove();
      fonts.remove();
    };
  }, []);

  const lock = useCallback(() => {
    try {
      sessionStorage.removeItem(UNLOCK_KEY);
    } catch {
      /* ignore */
    }
    setUnlocked(false);
  }, []);

  return (
    <div className="lx-root">
      <div className="lx-ambient" aria-hidden="true" />
      {unlocked ? <FolioDesk onLock={lock} /> : <LockScreen onUnlock={() => setUnlocked(true)} />}
    </div>
  );
}

/* =========================== lock screen =========================== */

function LockScreen({ onUnlock }: { onUnlock: () => void }) {
  const [pw, setPw] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [shake, setShake] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!pw || busy) return;
    if (!window.crypto?.subtle) {
      setError("This browser can't verify the key here. Open the page over https or localhost.");
      return;
    }
    setBusy(true);
    const hash = await sha256Hex(pw);
    setBusy(false);
    if (hash === ACCESS_HASH) {
      try {
        sessionStorage.setItem(UNLOCK_KEY, "1");
      } catch {
        /* still unlock for this render */
      }
      onUnlock();
    } else {
      setError("That key doesn't open this desk.");
      setPw("");
      setShake((s) => s + 1);
      inputRef.current?.focus();
    }
  }

  return (
    <main className="lx-lock">
      <form
        key={shake}
        className={`lx-lock-card${shake ? " lx-shake" : ""}`}
        onSubmit={submit}
        aria-labelledby="lx-lock-title"
      >
        <div className="lx-crest" aria-hidden="true">
          <span className="lx-crest-ring" />
          <span className="lx-crest-letter">L</span>
        </div>
        <p className="lx-eyebrow">Luxarna Hotel &amp; Spa</p>
        <h1 id="lx-lock-title" className="lx-lock-title">
          The Folio Desk
        </h1>
        <p className="lx-lock-sub">Private. Guest receipts are issued here.</p>

        <label htmlFor="lx-pw" className="lx-label">
          Access key
        </label>
        <div className="lx-pw-row">
          <input
            ref={inputRef}
            id="lx-pw"
            className="lx-input"
            type="password"
            autoComplete="current-password"
            value={pw}
            onChange={(e) => {
              setPw(e.target.value);
              if (error) setError("");
            }}
            aria-invalid={!!error}
            aria-describedby={error ? "lx-pw-err" : undefined}
          />
          <button type="submit" className="lx-btn lx-btn-brass" disabled={!pw || busy}>
            {busy ? "Checking…" : "Unlock"}
          </button>
        </div>
        <p id="lx-pw-err" className="lx-lock-err" role="alert">
          {error}
        </p>
      </form>
    </main>
  );
}

/* ============================ folio desk =========================== */

function FolioDesk({ onLock }: { onLock: () => void }) {
  const [form, setForm] = useState<FormState>(emptyForm);
  const [touched, setTouched] = useState<Partial<Record<FieldKey, boolean>>>({});
  const [attempted, setAttempted] = useState(false);
  const [receipt, setReceipt] = useState<Issued | null>(null);
  const [isIssued, setIsIssued] = useState(false);
  const [stampKey, setStampKey] = useState(0);

  const roomsQuery = useQuery<Room[]>({ queryKey: ["/api/rooms"] });
  const rooms = roomsQuery.data ?? [];
  const room = rooms.find((r) => String(r.id) === form.roomId);

  const roomGroups = useMemo(() => {
    const groups: { type: string; rooms: Room[] }[] = [];
    for (const r of rooms) {
      let g = groups.find((x) => x.type === r.type);
      if (!g) groups.push((g = { type: r.type, rooms: [] }));
      g.rooms.push(r);
    }
    return groups;
  }, [rooms]);

  /* Auto-fill the nightly rate when the room or check-in date changes. */
  const lastAuto = useRef("");
  useEffect(() => {
    if (!form.roomId) return;
    const sig = `${form.roomId}|${form.checkIn}`;
    if (sig === lastAuto.current) return;
    lastAuto.current = sig;
    const r = rateFor(form.roomId, form.checkIn);
    setForm((f) => ({ ...f, rate: plainFmt.format(r) }));
  }, [form.roomId, form.checkIn]);

  const set = useCallback(
    <K extends FieldKey>(key: K, value: FormState[K]) => {
      setForm((f) => ({ ...f, [key]: value }));
      setIsIssued(false); // any edit returns the receipt to draft
    },
    [],
  );

  const touch = (key: FieldKey) => setTouched((t) => (t[key] ? t : { ...t, [key]: true }));

  /* ---------- calculations + validation ---------- */
  const calc = useMemo(() => {
    const errors: Partial<Record<FieldKey, string>> = {};
    const inT = isoToUTC(form.checkIn);
    const outT = isoToUTC(form.checkOut);
    const nights = inT !== null && outT !== null ? Math.round((outT - inT) / DAY_MS) : null;
    const rate = parseAmount(form.rate);
    const paid = parseAmount(form.paid);
    const discountRaw = parseAmount(form.discount);
    const discount = discountRaw !== null && !Number.isNaN(discountRaw) ? discountRaw : 0;

    const subtotal =
      nights !== null && nights > 0 && rate !== null && !Number.isNaN(rate) && rate > 0
        ? nights * rate
        : null;
    const total = subtotal !== null ? Math.max(subtotal - discount, 0) : null;
    const balance =
      total !== null && paid !== null && !Number.isNaN(paid) ? Math.max(total - paid, 0) : null;

    if (form.name.trim().length < 2) errors.name = "Enter the guest's full name.";
    if (!form.address.trim()) errors.address = "Enter the guest's address.";
    if (!form.roomId) errors.roomId = "Choose the room.";
    if (inT === null) errors.checkIn = "Pick the check-in date.";
    if (outT === null) errors.checkOut = "Pick the check-out date.";
    else if (nights !== null && nights <= 0) errors.checkOut = "Check-out must be after check-in.";

    if (rate === null) errors.rate = "Enter the nightly rate.";
    else if (Number.isNaN(rate)) errors.rate = "Numbers only, e.g. 40,000.";
    else if (rate <= 0) errors.rate = "The rate must be more than ₦0.";

    if (paid === null) errors.paid = "Enter the amount paid.";
    else if (Number.isNaN(paid)) errors.paid = "Numbers only, e.g. 760,000.";
    else if (paid <= 0) errors.paid = "The amount paid must be more than ₦0.";
    else if (total !== null && paid > total + 0.001)
      errors.paid = `That's more than the total of ${money(total)}.`;

    if (isoToUTC(form.paymentDate) === null) errors.paymentDate = "Pick the payment date.";

    if (discountRaw !== null) {
      if (Number.isNaN(discountRaw)) errors.discount = "Numbers only, e.g. 80,000.";
      else if (subtotal !== null && discountRaw >= subtotal)
        errors.discount = `Must be less than the room total of ${money(subtotal)}.`;
    }

    const missing = [
      ...REQUIRED.filter((f) => errors[f.key]).map((f) => f.label),
      ...(errors.discount ? ["Discount"] : []),
    ];
    const doneCount = REQUIRED.filter((f) => !errors[f.key]).length;

    return {
      errors,
      missing,
      doneCount,
      valid: missing.length === 0,
      nights: nights !== null && nights > 0 ? nights : null,
      rate: rate !== null && !Number.isNaN(rate) && rate > 0 ? rate : null,
      paid: paid !== null && !Number.isNaN(paid) ? paid : null,
      discount: discount > 0 && !errors.discount ? discount : 0,
      subtotal,
      total,
      balance,
    };
  }, [form]);

  const showErr = (key: FieldKey) => (attempted || touched[key] ? calc.errors[key] : undefined);

  /* ---------- actions ---------- */
  function issue() {
    setAttempted(true);
    if (!calc.valid) {
      const first =
        REQUIRED.find((f) => calc.errors[f.key])?.key ?? (calc.errors.discount ? "discount" : null);
      if (first) document.getElementById(`lx-f-${first}`)?.focus();
      return;
    }
    if (!receipt) {
      const issueDate = todayISO();
      setReceipt({ receiptNo: nextReceiptNo(issueDate), issueDate });
    }
    setIsIssued(true);
    setStampKey((k) => k + 1);
  }

  function newReceipt() {
    setForm(emptyForm());
    setTouched({});
    setAttempted(false);
    setReceipt(null);
    setIsIssued(false);
    lastAuto.current = "";
    document.getElementById("lx-f-name")?.focus();
  }

  function saveAsPdf() {
    if (!isIssued) return;
    const prev = document.title;
    const safeName = form.name.trim().replace(/\s+/g, "_").replace(/[^\w-]/g, "");
    document.title = `Luxarna_Guest_Invoice_Receipt_${safeName}`;
    const restore = () => {
      document.title = prev;
      window.removeEventListener("afterprint", restore);
    };
    window.addEventListener("afterprint", restore);
    window.print();
    // Some browsers fire afterprint before print() returns, others never fire it.
    setTimeout(restore, 1500);
  }

  const issueDate = receipt?.issueDate ?? todayISO();
  const pct = Math.round((calc.doneCount / REQUIRED.length) * 100);

  return (
    <>
      <header className="lx-topbar">
        <div className="lx-brand">
          <span className="lx-monogram" aria-hidden="true">
            L
          </span>
          <div>
            <p className="lx-eyebrow">Luxarna Hotel &amp; Spa</p>
            <p className="lx-brand-title">Folio Desk</p>
          </div>
        </div>
        <button type="button" className="lx-btn lx-btn-ghost" onClick={onLock}>
          <LockIcon /> Lock
        </button>
      </header>

      <main className="lx-desk">
        {/* --------------------------- form --------------------------- */}
        <section className="lx-panel" aria-labelledby="lx-form-title">
          <div className="lx-panel-head">
            <h1 id="lx-form-title" className="lx-panel-title">
              Issue a guest receipt
            </h1>
            <div
              className="lx-meter"
              role="progressbar"
              aria-label="Required fields completed"
              aria-valuemin={0}
              aria-valuemax={REQUIRED.length}
              aria-valuenow={calc.doneCount}
            >
              <span className="lx-meter-fill" style={{ width: `${pct}%` }} />
            </div>
            <p className="lx-meter-text">
              {calc.doneCount} of {REQUIRED.length} required details complete
            </p>
          </div>

          <form
            className="lx-form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              issue();
            }}
          >
            <fieldset className="lx-fieldset">
              <legend className="lx-legend">
                <span className="lx-numeral">I</span> The guest
              </legend>
              <Field id="name" label="Full name" error={showErr("name")}>
                <input
                  id="lx-f-name"
                  className="lx-input"
                  autoComplete="off"
                  value={form.name}
                  onChange={(e) => set("name", e.target.value)}
                  onBlur={() => touch("name")}
                  placeholder="e.g. Uzichi Gospel"
                  {...errProps("name", showErr("name"))}
                />
              </Field>
              <Field id="address" label="Address" error={showErr("address")}>
                <textarea
                  id="lx-f-address"
                  className="lx-input lx-textarea"
                  rows={3}
                  value={form.address}
                  onChange={(e) => set("address", e.target.value)}
                  onBlur={() => touch("address")}
                  placeholder={"Street, city, region\nCountry"}
                  {...errProps("address", showErr("address"))}
                />
              </Field>
            </fieldset>

            <fieldset className="lx-fieldset">
              <legend className="lx-legend">
                <span className="lx-numeral">II</span> The stay
              </legend>
              <Field
                id="roomId"
                label="Room"
                error={
                  showErr("roomId") ??
                  (roomsQuery.isError ? "Couldn't load rooms. Refresh to try again." : undefined)
                }
              >
                <select
                  id="lx-f-roomId"
                  className="lx-input lx-select"
                  value={form.roomId}
                  onChange={(e) => set("roomId", e.target.value)}
                  onBlur={() => touch("roomId")}
                  {...errProps("roomId", showErr("roomId"))}
                >
                  <option value="">{roomsQuery.isLoading ? "Loading rooms…" : "Select a room"}</option>
                  {roomGroups.map((g) => (
                    <optgroup key={g.type} label={g.type}>
                      {g.rooms.map((r) => (
                        <option key={r.id} value={String(r.id)}>
                          Room {r.id} — {r.name}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </Field>
              <div className="lx-row">
                <Field id="checkIn" label="Check-in" error={showErr("checkIn")}>
                  <input
                    id="lx-f-checkIn"
                    type="date"
                    className="lx-input"
                    value={form.checkIn}
                    onChange={(e) => set("checkIn", e.target.value)}
                    onBlur={() => touch("checkIn")}
                    {...errProps("checkIn", showErr("checkIn"))}
                  />
                </Field>
                <Field id="checkOut" label="Check-out" error={showErr("checkOut")}>
                  <input
                    id="lx-f-checkOut"
                    type="date"
                    className="lx-input"
                    value={form.checkOut}
                    min={form.checkIn || undefined}
                    onChange={(e) => set("checkOut", e.target.value)}
                    onBlur={() => touch("checkOut")}
                    {...errProps("checkOut", showErr("checkOut"))}
                  />
                </Field>
              </div>
              <Field
                id="rate"
                label="Nightly rate (₦)"
                hint={
                  form.roomId
                    ? `Auto-filled from the ${form.checkIn && form.checkIn < RATE_CUTOVER ? "pre-17 Nov" : "current"} price list. You can change it.`
                    : undefined
                }
                error={showErr("rate")}
              >
                <AmountInput
                  field="rate"
                  value={form.rate}
                  onChange={(v) => set("rate", v)}
                  onBlur={() => touch("rate")}
                  error={showErr("rate")}
                />
              </Field>
              <p className="lx-calc" aria-live="polite">
                {calc.nights && calc.rate ? (
                  <>
                    <strong>{calc.nights}</strong> {calc.nights === 1 ? "night" : "nights"} ×{" "}
                    {money(calc.rate)} = <strong>{money(calc.nights * calc.rate)}</strong>
                  </>
                ) : (
                  "Nights × rate appears here."
                )}
              </p>
            </fieldset>

            <fieldset className="lx-fieldset">
              <legend className="lx-legend">
                <span className="lx-numeral">III</span> Settlement
              </legend>
              <div className="lx-row">
                <Field id="paid" label="Amount paid (₦)" error={showErr("paid")}>
                  <AmountInput
                    field="paid"
                    value={form.paid}
                    onChange={(v) => set("paid", v)}
                    onBlur={() => touch("paid")}
                    error={showErr("paid")}
                  />
                </Field>
                <Field id="paymentDate" label="Payment date" error={showErr("paymentDate")}>
                  <input
                    id="lx-f-paymentDate"
                    type="date"
                    className="lx-input"
                    value={form.paymentDate}
                    onChange={(e) => set("paymentDate", e.target.value)}
                    onBlur={() => touch("paymentDate")}
                    {...errProps("paymentDate", showErr("paymentDate"))}
                  />
                </Field>
              </div>
              <Field id="discount" label="Discount (₦)" optional error={calc.errors.discount}>
                <AmountInput
                  field="discount"
                  value={form.discount}
                  onChange={(v) => set("discount", v)}
                  onBlur={() => touch("discount")}
                  error={calc.errors.discount}
                  placeholder="None"
                />
              </Field>
              <div className="lx-field">
                <span className="lx-label" id="lx-method-label">
                  Payment method <span className="lx-optional">optional</span>
                </span>
                <div className="lx-pills" role="radiogroup" aria-labelledby="lx-method-label">
                  {PAYMENT_METHODS.map((m) => (
                    <label key={m || "none"} className="lx-pill">
                      <input
                        type="radio"
                        name="lx-method"
                        value={m}
                        checked={form.method === m}
                        onChange={() => set("method", m)}
                      />
                      <span>{m || "Not shown"}</span>
                    </label>
                  ))}
                </div>
              </div>
            </fieldset>

            <div className="lx-actions">
              {!calc.valid && (attempted || Object.keys(touched).length > 0) && (
                <div className="lx-missing" role="status">
                  <span className="lx-missing-title">Still needed</span>
                  <ul>
                    {calc.missing.map((m) => (
                      <li key={m}>{m}</li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="lx-btn-row">
                <button type="submit" className="lx-btn lx-btn-brass lx-btn-lg">
                  <StampIcon /> {isIssued ? "Issued" : receipt ? "Re-issue receipt" : "Issue receipt"}
                </button>
                <button
                  type="button"
                  className="lx-btn lx-btn-outline lx-btn-lg"
                  onClick={saveAsPdf}
                  disabled={!isIssued}
                  title={isIssued ? undefined : "Issue the receipt first"}
                >
                  <PrintIcon /> Save as PDF
                </button>
              </div>
              <div className="lx-btn-row lx-btn-row-sub">
                {receipt && (
                  <span className="lx-receipt-no">
                    {receipt.receiptNo}
                    {!isIssued && " · edited, re-issue to finalise"}
                  </span>
                )}
                <button type="button" className="lx-link" onClick={newReceipt}>
                  Start a new receipt
                </button>
              </div>
            </div>
          </form>
        </section>

        {/* ------------------------- preview -------------------------- */}
        <section className="lx-preview" aria-label="Receipt preview">
          <p className="lx-preview-label" aria-hidden="true">
            <span className={`lx-dot${isIssued ? " lx-dot-live" : ""}`} />
            {isIssued ? "Issued · ready to save" : "Live preview · draft"}
          </p>
          <ScaledSheet>
            <Receipt
              form={form}
              room={room}
              calc={calc}
              issueDate={issueDate}
              receiptNo={receipt?.receiptNo}
              issued={isIssued}
              stampKey={stampKey}
            />
          </ScaledSheet>
        </section>
      </main>
    </>
  );
}

/* ------------------------- small components ------------------------ */

function errProps(key: FieldKey, error?: string) {
  return {
    "aria-invalid": error ? true : undefined,
    "aria-describedby": error ? `lx-e-${key}` : undefined,
  } as const;
}

function Field({
  id,
  label,
  error,
  hint,
  optional,
  children,
}: {
  id: FieldKey;
  label: string;
  error?: string;
  hint?: string;
  optional?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`lx-field${error ? " lx-has-error" : ""}`}>
      <label htmlFor={`lx-f-${id}`} className="lx-label">
        {label} {optional && <span className="lx-optional">optional</span>}
      </label>
      {children}
      {error ? (
        <p id={`lx-e-${id}`} className="lx-error">
          {error}
        </p>
      ) : hint ? (
        <p className="lx-hint">{hint}</p>
      ) : null}
    </div>
  );
}

function AmountInput({
  field,
  value,
  onChange,
  onBlur,
  error,
  placeholder = "0",
}: {
  field: FieldKey;
  value: string;
  onChange: (v: string) => void;
  onBlur: () => void;
  error?: string;
  placeholder?: string;
}) {
  return (
    <div className="lx-money">
      <span className="lx-money-sym" aria-hidden="true">
        ₦
      </span>
      <input
        id={`lx-f-${field}`}
        className="lx-input"
        inputMode="decimal"
        autoComplete="off"
        placeholder={placeholder}
        value={value}
        onChange={(e: ChangeEvent<HTMLInputElement>) => onChange(e.target.value)}
        onBlur={() => {
          const n = parseAmount(value);
          if (n !== null && !Number.isNaN(n)) {
            const pretty = plainFmt.format(n);
            if (pretty !== value) onChange(pretty);
          }
          onBlur();
        }}
        {...errProps(field, error)}
      />
    </div>
  );
}

/** Keeps the A4 receipt at its true size, scaled down to fit narrow screens. */
function ScaledSheet({ children }: { children: ReactNode }) {
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ scale: 1, height: 0 });

  useLayoutEffect(() => {
    const o = outer.current;
    const i = inner.current;
    if (!o || !i) return;
    const measure = () => {
      const scale = Math.min(1, o.clientWidth / i.offsetWidth);
      setBox({ scale, height: i.offsetHeight * scale });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(o);
    ro.observe(i);
    return () => ro.disconnect();
  }, []);

  return (
    <div
      ref={outer}
      className="lx-stage"
      style={{ height: box.height || undefined }}
    >
      <div
        ref={inner}
        className="lx-sheet-wrap"
        style={{ transform: `scale(${box.scale})` }}
      >
        {children}
      </div>
    </div>
  );
}

/* ============================== receipt ============================ */

type Calc = {
  nights: number | null;
  rate: number | null;
  paid: number | null;
  discount: number;
  subtotal: number | null;
  total: number | null;
  balance: number | null;
};

function Ph({ children }: { children: ReactNode }) {
  return <span className="lx-ph">{children}</span>;
}

function Receipt({
  form,
  room,
  calc,
  issueDate,
  receiptNo,
  issued,
  stampKey,
}: {
  form: FormState;
  room?: Room;
  calc: Calc;
  issueDate: string;
  receiptNo?: string;
  issued: boolean;
  stampKey: number;
}) {
  const accommodation = room ? `${room.type} (Room ${room.id})` : null;
  const checkInText = formatDate(form.checkIn);
  const checkOutText = formatDate(form.checkOut);
  const settled = calc.balance !== null && calc.balance <= 0.004;
  const hasBalance = calc.balance !== null && !settled;
  const nightsText = calc.nights ? `${calc.nights} ${calc.nights === 1 ? "Night" : "Nights"}` : null;
  const arrivalStatus =
    form.checkIn && form.checkIn > issueDate ? "Reserved" : "Checked In";
  const stayStatus =
    calc.balance === null || !form.checkIn
      ? null
      : `${arrivalStatus} / ${settled ? "Settled" : "Balance Due"}`;

  return (
    <article className={`lx-sheet${issued ? " lx-is-issued" : ""}`}>
      {!issued && (
        <div className="lx-watermark" aria-hidden="true">
          DRAFT
        </div>
      )}

      <header className="lx-r-head">
        <div>
          <p className="lx-r-hotel">LUXARNA HOTEL &amp; SPA</p>
          <p className="lx-r-sub">Port Harcourt, Rivers State, Nigeria</p>
          <p className="lx-r-sub">Front Desk &amp; Guest Services</p>
        </div>
        <div className="lx-r-head-right">
          <p className="lx-r-doc">GUEST INVOICE / PAYMENT RECEIPT</p>
          {issued ? (
            <span
              key={stampKey}
              className={`lx-badge lx-stamp ${hasBalance ? "lx-badge-part" : "lx-badge-paid"}`}
            >
              {hasBalance ? "PART PAYMENT" : "PAID"}
            </span>
          ) : (
            <span className="lx-badge lx-badge-draft">DRAFT</span>
          )}
        </div>
      </header>
      <div className="lx-r-rule" />

      <div className="lx-r-boxes">
        <div className="lx-r-box">
          <h2 className="lx-r-box-title">BILLED TO</h2>
          <dl className="lx-r-dl">
            <dt>Guest Name</dt>
            <dd>{form.name.trim() || <Ph>Guest name</Ph>}</dd>
            <dt>Address</dt>
            <dd className="lx-r-address">{form.address.trim() || <Ph>Guest address</Ph>}</dd>
            <dt>Accommodation</dt>
            <dd>{accommodation ?? <Ph>Room</Ph>}</dd>
            <dt>Payment Status</dt>
            <dd>
              {calc.balance === null ? (
                <Ph>—</Ph>
              ) : settled ? (
                <span className="lx-r-ok">Paid in Full</span>
              ) : (
                <span className="lx-r-warn">
                  Part Payment — {money(calc.balance)} balance due
                </span>
              )}
            </dd>
          </dl>
        </div>
        <div className="lx-r-box">
          <h2 className="lx-r-box-title">RECEIPT &amp; FOLIO DETAILS</h2>
          <dl className="lx-r-dl">
            <dt>Receipt No.</dt>
            <dd className="lx-r-mono">{receiptNo ?? <Ph>Assigned when issued</Ph>}</dd>
            <dt>Issue Date</dt>
            <dd>{formatDate(issueDate)}</dd>
            <dt>Currency</dt>
            <dd>Nigerian Naira (₦ / NGN)</dd>
            {form.method && (
              <>
                <dt>Payment Method</dt>
                <dd>{form.method}</dd>
              </>
            )}
          </dl>
        </div>
      </div>

      <table className="lx-r-table">
        <thead>
          <tr>
            <th>Room Type</th>
            <th>Check-in Date</th>
            <th>Check-out Date</th>
            <th>Duration</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>{room?.type ?? <Ph>—</Ph>}</td>
            <td>{checkInText || <Ph>—</Ph>}</td>
            <td>{checkOutText || <Ph>—</Ph>}</td>
            <td>{nightsText ?? <Ph>—</Ph>}</td>
            <td>{stayStatus ?? <Ph>—</Ph>}</td>
          </tr>
        </tbody>
      </table>

      <table className="lx-r-table lx-r-items">
        <thead>
          <tr>
            <th>Date</th>
            <th>Description</th>
            <th className="lx-num">Rate (₦)</th>
            <th className="lx-num">Amount (₦)</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td className="lx-nowrap">{checkInText || <Ph>—</Ph>}</td>
            <td>
              {accommodation && nightsText && checkInText && checkOutText ? (
                `Accommodation — ${accommodation} (${nightsText}: ${checkInText} – ${checkOutText})`
              ) : (
                <Ph>Accommodation — room, nights and dates</Ph>
              )}
            </td>
            <td className="lx-num">{calc.rate !== null ? num(calc.rate) : <Ph>—</Ph>}</td>
            <td className="lx-num">{calc.subtotal !== null ? num(calc.subtotal) : <Ph>—</Ph>}</td>
          </tr>
        </tbody>
      </table>

      <div className="lx-r-totals">
        <div className="lx-r-trow">
          <span>Subtotal</span>
          <span>{calc.subtotal !== null ? money(calc.subtotal) : "—"}</span>
        </div>
        {calc.discount > 0 && (
          <div className="lx-r-trow">
            <span>Discount</span>
            <span>− {money(calc.discount)}</span>
          </div>
        )}
        <div className="lx-r-trow lx-r-total">
          <span>Total Invoice Amount</span>
          <span>{calc.total !== null ? money(calc.total) : "—"}</span>
        </div>
        <div className="lx-r-trow">
          <span>
            Amount Paid{form.paymentDate && formatDate(form.paymentDate) ? ` (${formatDate(form.paymentDate)})` : ""}
          </span>
          <span>{calc.paid !== null ? money(calc.paid) : "—"}</span>
        </div>
        <div
          className={`lx-r-trow lx-r-balance ${
            calc.balance === null ? "" : settled ? "lx-r-balance-ok" : "lx-r-balance-due"
          }`}
        >
          <span>Balance Due</span>
          <span>{calc.balance !== null ? money(calc.balance) : "—"}</span>
        </div>
      </div>

      <section className="lx-r-notes">
        <h2 className="lx-r-box-title">FRONT DESK NOTES</h2>
        <p>
          Thank you for choosing Luxarna Hotel &amp; Spa. Standard check-out time is 12:00 PM on{" "}
          {checkOutText || <Ph>check-out date</Ph>}. Please present this receipt at the Front Desk
          upon departure or for any billing inquiries during your stay.
        </p>
      </section>

      <div className="lx-r-sigs">
        <div className="lx-r-sig">
          <span className="lx-r-sig-line" />
          Guest Signature ({form.name.trim() || "Guest"})
        </div>
        <div className="lx-r-sig">
          <span className="lx-r-sig-line" />
          Front Desk Agent / Authorized Stamp
        </div>
      </div>

      <footer className="lx-r-foot">
        Luxarna Hotel &amp; Spa • Port Harcourt, Rivers State • Official Computer-Generated Guest
        Folio &amp; Receipt
      </footer>
    </article>
  );
}

/* ------------------------------- icons ----------------------------- */

const iconProps = {
  width: 16,
  height: 16,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

function LockIcon() {
  return (
    <svg {...iconProps}>
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  );
}
function StampIcon() {
  return (
    <svg {...iconProps}>
      <path d="M9 3h6l-1 7h-4z" />
      <path d="M4 14h16v3H4z" />
      <path d="M6 21h12" />
    </svg>
  );
}
function PrintIcon() {
  return (
    <svg {...iconProps}>
      <path d="M6 9V3h12v6" />
      <rect x="3" y="9" width="18" height="8" rx="2" />
      <path d="M7 14h10v7H7z" />
    </svg>
  );
}
