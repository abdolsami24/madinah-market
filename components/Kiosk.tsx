"use client";

// Kiosk mode (2026-11-28) — the counter self-order panel, designed
// PORTRAIT-FIRST for the iPad in the Square stand on the counter
// (~820×1180 CSS px): a full-screen photo attract screen with a big
// "Tap to Order" headline (the Square attract screen's spirit), a
// category rail + big touch cards, a bottom-sheet option picker, a
// full-screen bag review and a confirmation screen with a giant
// order number. Everything is a large touch target; nothing here
// links to /admin, /kitchen or /account, and there is no sign-in,
// delivery or points UI — pickup + pay at the counter only. The bag
// screen offers an optional tip (preset $ buttons or a custom keypad
// amount, default: no tip), collected at the counter with the total.
//
// Prices shown here are display-only: POST /api/kiosk/order rebuilds
// and re-prices the order server-side before saving it.

import { useEffect, useMemo, useRef, useState } from "react";
import { formatCents, type MenuItem } from "@/lib/menu";
import { optionsSignature, type SelectedOption } from "@/lib/menuOptions";
import { computeServiceFeeCents, type ServiceFeeConfig } from "@/lib/feePricing";
import { taxFor } from "@/lib/pricing";

interface CartLine {
  key: string;
  id: string;
  name: string;
  photo: string;
  /** Per-unit price INCLUDING chosen options, in cents. */
  unit_cents: number;
  options: SelectedOption[];
  qty: number;
}

type Screen = "attract" | "order" | "done";

const IDLE_MS = 20_000; // walk-away reset while ordering — 20s, matching Flash Order (owner, 2026-11-28)
const DONE_MS = 15_000; // confirmation screen lifetime
const ATTRACT_ROTATE_MS = 5_000;

export default function Kiosk({
  menu,
  categories,
  photos,
  attractPhotos,
  unavailableIds,
  serviceFee,
}: {
  menu: MenuItem[];
  categories: string[];
  photos: Record<string, string>;
  attractPhotos: string[];
  unavailableIds: string[];
  serviceFee: ServiceFeeConfig;
}) {
  const [screen, setScreen] = useState<Screen>("attract");
  const [category, setCategory] = useState<string>(categories[0] ?? "");
  const [cart, setCart] = useState<CartLine[]>([]);
  const [sheetItem, setSheetItem] = useState<MenuItem | null>(null);
  const [bagOpen, setBagOpen] = useState(false);
  const [tipCents, setTipCents] = useState(0);
  const [tipIsCustom, setTipIsCustom] = useState(false);
  const [tipPadOpen, setTipPadOpen] = useState(false);
  const [name, setName] = useState("");
  const [placing, setPlacing] = useState(false);
  const [placeError, setPlaceError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState<{ id: number; total: number } | null>(
    null
  );
  const [attractIdx, setAttractIdx] = useState(0);
  const [lockState, setLockState] = useState<"checking" | "locked" | "unlocked">(
    "checking"
  );
  const lastActivityRef = useRef<number>(Date.now());

  // Device lock: ask the server whether THIS browser is the store's
  // unlocked tablet. Until it answers we show a plain loading screen;
  // a locked browser only ever sees the PIN pad — the menu below is
  // never rendered for it. Any error fails CLOSED (locked).
  useEffect(() => {
    let alive = true;
    fetch("/api/kiosk/unlock")
      .then((r) => r.json())
      .then((d: { unlocked?: boolean }) => {
        if (alive) setLockState(d?.unlocked ? "unlocked" : "locked");
      })
      .catch(() => {
        if (alive) setLockState("locked");
      });
    return () => {
      alive = false;
    };
  }, []);

  const unavailable = useMemo(() => new Set(unavailableIds), [unavailableIds]);
  const photoOf = (m: MenuItem) => photos[m.id] ?? m.image;
  const itemsInCategory = useMemo(
    () => menu.filter((m) => m.category === category),
    [menu, category]
  );
  const cartCount = cart.reduce((s, l) => s + l.qty, 0);
  const subtotal = cart.reduce((s, l) => s + l.unit_cents * l.qty, 0);
  const serviceFeeCents = computeServiceFeeCents(subtotal, serviceFee);
  const taxCents = taxFor(subtotal);
  const total = subtotal + serviceFeeCents + taxCents + tipCents;

  const resetAll = () => {
    setCart([]);
    setSheetItem(null);
    setBagOpen(false);
    setTipCents(0);
    setTipIsCustom(false);
    setTipPadOpen(false);
    setName("");
    setPlaceError(null);
    setConfirmed(null);
    setCategory(categories[0] ?? "");
    setScreen("attract");
  };

  // Attract photo rotation.
  useEffect(() => {
    if (screen !== "attract" || attractPhotos.length < 2) return;
    const t = setInterval(
      () => setAttractIdx((i) => (i + 1) % attractPhotos.length),
      ATTRACT_ROTATE_MS
    );
    return () => clearInterval(t);
  }, [screen, attractPhotos.length]);

  // Idle reset while ordering (never while the confirmation shows —
  // that screen has its own shorter countdown below).
  useEffect(() => {
    if (screen !== "order") return;
    const t = setInterval(() => {
      if (Date.now() - lastActivityRef.current > IDLE_MS) resetAll();
    }, 1000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen]);

  // Confirmation auto-reset.
  useEffect(() => {
    if (screen !== "done") return;
    const t = setTimeout(resetAll, DONE_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen]);

  const bumpActivity = () => {
    lastActivityRef.current = Date.now();
  };

  const addLine = (item: MenuItem, options: SelectedOption[], qty: number) => {
    const unit =
      item.price_cents + options.reduce((s, o) => s + o.price_delta_cents, 0);
    const key = `${item.id}||${optionsSignature(options)}`;
    setCart((prev) => {
      const existing = prev.find((l) => l.key === key);
      if (existing) {
        return prev.map((l) =>
          l.key === key ? { ...l, qty: Math.min(50, l.qty + qty) } : l
        );
      }
      return [
        ...prev,
        {
          key,
          id: item.id,
          name: item.name,
          photo: photoOf(item),
          unit_cents: unit,
          options,
          qty,
        },
      ];
    });
    setSheetItem(null);
  };

  const setLineQty = (key: string, qty: number) => {
    setCart((prev) =>
      qty <= 0
        ? prev.filter((l) => l.key !== key)
        : prev.map((l) => (l.key === key ? { ...l, qty } : l))
    );
  };

  const placeOrder = async () => {
    if (cart.length === 0 || placing) return;
    setPlacing(true);
    setPlaceError(null);
    try {
      const res = await fetch("/api/kiosk/order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: cart.map((l) => ({
            id: l.id,
            qty: l.qty,
            options: l.options.map((o) => ({ group: o.group, name: o.name })),
          })),
          customer_name: name.trim() || undefined,
          tip_cents: tipCents,
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        order_id?: number;
        total_cents?: number;
        error?: string;
      } | null;
      if (!res.ok || !data?.ok || typeof data.order_id !== "number") {
        throw new Error(
          data?.error || "Something went wrong — please ask at the counter."
        );
      }
      setConfirmed({ id: data.order_id, total: data.total_cents ?? total });
      setScreen("done");
    } catch (err) {
      setPlaceError(
        err instanceof Error
          ? err.message
          : "Something went wrong — please ask at the counter."
      );
    } finally {
      setPlacing(false);
    }
  };

  return (
    <div
      className="kiosk-root"
      onPointerDown={bumpActivity}
      onKeyDown={bumpActivity}
    >
      {lockState === "checking" && (
        <div className="kiosk-loading" role="status">
          <span className="kiosk-brand">MADINAH MARKET</span>
        </div>
      )}

      {lockState === "locked" && (
        <LockScreen onUnlocked={() => setLockState("unlocked")} />
      )}

      {lockState === "unlocked" && screen === "attract" && (
        <button
          type="button"
          className="kiosk-attract"
          onClick={() => {
            bumpActivity();
            setScreen("order");
          }}
          aria-label="Tap to order"
        >
          {attractPhotos.length > 0 && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              className="kiosk-attract-photo"
              src={attractPhotos[attractIdx % attractPhotos.length]}
              alt=""
            />
          )}
          <span className="kiosk-attract-shade" />
          <span className="kiosk-attract-copy">
            <span className="kiosk-brand">MADINAH MARKET</span>
            <span className="kiosk-attract-sub">
              Aurora, Colorado · 100% Halal
            </span>
            <span className="kiosk-tap">Tap to Order</span>
            <span className="kiosk-attract-hint">
              Kabobs · Platters · Sandwiches — made fresh to order
            </span>
          </span>
          <span className="kiosk-attract-foot">
            3126 S Parker Rd, Aurora, CO · 720-763-0786
          </span>
        </button>
      )}

      {lockState === "unlocked" && screen === "order" && (
        <div className="kiosk-order">
          <header className="kiosk-head">
            <div className="kiosk-head-brand">
              <span className="kiosk-head-name">MADINAH MARKET</span>
              <span className="kiosk-head-sub">Pickup · Pay at the counter</span>
            </div>
            <button type="button" className="kiosk-startover" onClick={resetAll}>
              ↺ Start over
            </button>
          </header>

          <div className="kiosk-main">
            <nav className="kiosk-rail" aria-label="Categories">
              {categories.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`kiosk-cat${c === category ? " active" : ""}`}
                  onClick={() => setCategory(c)}
                >
                  {c}
                </button>
              ))}
            </nav>

            <section className="kiosk-grid-wrap">
              <div className="kiosk-grid">
                {itemsInCategory.map((m) => {
                  const soldOut = unavailable.has(m.id);
                  return (
                    <button
                      key={m.id}
                      type="button"
                      className="kiosk-card"
                      disabled={soldOut}
                      onClick={() => setSheetItem(m)}
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={photoOf(m)} alt={m.name} loading="lazy" />
                      <span className="kiosk-card-body">
                        <span className="kiosk-card-name">
                          {m.number && <span className="kiosk-num">{m.number}</span>}
                          {m.name}
                        </span>
                        <span className="kiosk-card-row">
                          <span className="kiosk-card-price">
                            {formatCents(m.price_cents)}
                          </span>
                          <span className="kiosk-card-add">
                            {soldOut ? "Sold out" : "Add +"}
                          </span>
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          </div>

          <footer className="kiosk-cartbar">
            <div className="kiosk-cart-info">
              <strong>
                {cartCount === 0
                  ? "Your order is empty"
                  : `${cartCount} item${cartCount === 1 ? "" : "s"}`}
              </strong>
              <span>{formatCents(total)}</span>
            </div>
            <button
              type="button"
              className="kiosk-review-btn"
              disabled={cartCount === 0}
              onClick={() => setBagOpen(true)}
            >
              Review order →
            </button>
          </footer>

          {sheetItem && (
            <OptionSheet
              item={sheetItem}
              photo={photoOf(sheetItem)}
              onClose={() => setSheetItem(null)}
              onAdd={(options, qty) => addLine(sheetItem, options, qty)}
            />
          )}

          {bagOpen && (
            <div className="kiosk-bag" role="dialog" aria-modal="true" aria-label="Your order">
              <header className="kiosk-bag-head">
                <h2>Your order</h2>
                <button
                  type="button"
                  className="kiosk-bag-close"
                  onClick={() => setBagOpen(false)}
                  aria-label="Back to menu"
                >
                  ✕
                </button>
              </header>
              <div className="kiosk-bag-lines">
                {cart.map((l) => (
                  <div className="kiosk-bag-line" key={l.key}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={l.photo} alt="" />
                    <div className="kiosk-bag-line-main">
                      <strong>{l.name}</strong>
                      {l.options.length > 0 && (
                        <span className="kiosk-bag-opts">
                          {l.options.map((o) => o.name).join(" · ")}
                        </span>
                      )}
                      <span className="kiosk-bag-unit">
                        {formatCents(l.unit_cents)} each
                      </span>
                    </div>
                    <div className="kiosk-stepper">
                      <button
                        type="button"
                        onClick={() => setLineQty(l.key, l.qty - 1)}
                        aria-label="One less"
                      >
                        −
                      </button>
                      <span>{l.qty}</span>
                      <button
                        type="button"
                        onClick={() => setLineQty(l.key, Math.min(50, l.qty + 1))}
                        aria-label="One more"
                      >
                        +
                      </button>
                    </div>
                    <strong className="kiosk-bag-total">
                      {formatCents(l.unit_cents * l.qty)}
                    </strong>
                  </div>
                ))}
              </div>
              <div className="kiosk-tip">
                <span className="kiosk-tip-label">Add a tip?</span>
                <div className="kiosk-tip-row">
                  <button
                    type="button"
                    className={`kiosk-tip-btn${tipCents === 0 ? " on" : ""}`}
                    aria-pressed={tipCents === 0}
                    onClick={() => {
                      setTipCents(0);
                      setTipIsCustom(false);
                    }}
                  >
                    No tip
                  </button>
                  {[100, 200, 300, 500].map((amount) => (
                    <button
                      key={amount}
                      type="button"
                      className={`kiosk-tip-btn${
                        !tipIsCustom && tipCents === amount ? " on" : ""
                      }`}
                      aria-pressed={!tipIsCustom && tipCents === amount}
                      onClick={() => {
                        setTipCents(amount);
                        setTipIsCustom(false);
                      }}
                    >
                      {formatCents(amount)}
                    </button>
                  ))}
                  <button
                    type="button"
                    className={`kiosk-tip-btn${tipIsCustom ? " on" : ""}`}
                    aria-pressed={tipIsCustom}
                    onClick={() => setTipPadOpen(true)}
                  >
                    {tipIsCustom ? formatCents(tipCents) : "Custom"}
                  </button>
                </div>
              </div>
              <div className="kiosk-bag-summary">
                <div>
                  <span>Subtotal</span>
                  <span>{formatCents(subtotal)}</span>
                </div>
                {serviceFeeCents > 0 && (
                  <div>
                    <span>Service fee</span>
                    <span>{formatCents(serviceFeeCents)}</span>
                  </div>
                )}
                <div>
                  <span>Tax</span>
                  <span>{formatCents(taxCents)}</span>
                </div>
                {tipCents > 0 && (
                  <div>
                    <span>Tip</span>
                    <span>{formatCents(tipCents)}</span>
                  </div>
                )}
                <div className="kiosk-bag-grand">
                  <span>Total</span>
                  <span>{formatCents(total)}</span>
                </div>
                <p className="kiosk-bag-note">Pay at the counter — cash or card.</p>
              </div>
              <label className="kiosk-name">
                <span>Name for the order (optional)</span>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value.slice(0, 40))}
                  placeholder="e.g. Sam"
                  autoComplete="off"
                />
              </label>
              {placeError && <p className="kiosk-error">{placeError}</p>}
              <button
                type="button"
                className="kiosk-place-btn"
                disabled={placing || cart.length === 0}
                onClick={placeOrder}
              >
                {placing ? "Sending to the kitchen…" : "Place order →"}
              </button>
              {tipPadOpen && (
                <TipPad
                  initialCents={tipIsCustom ? tipCents : 0}
                  onCancel={() => setTipPadOpen(false)}
                  onConfirm={(cents) => {
                    setTipCents(cents);
                    setTipIsCustom(true);
                    setTipPadOpen(false);
                  }}
                />
              )}
            </div>
          )}
        </div>
      )}

      {lockState === "unlocked" && screen === "done" && confirmed && (
        <div className="kiosk-done">
          <span className="kiosk-done-check" aria-hidden="true">
            ✓
          </span>
          <p className="kiosk-done-label">Your order number</p>
          <p className="kiosk-done-number">{confirmed.id}</p>
          <p className="kiosk-done-text">
            We&apos;re making it now.
            <br />
            Please pay <strong>{formatCents(confirmed.total)}</strong> at the
            counter and listen for your number.
          </p>
          <button type="button" className="kiosk-done-btn" onClick={resetAll}>
            Done
          </button>
          <span className="kiosk-done-bar" aria-hidden="true" />
        </div>
      )}
    </div>
  );
}

/** Bottom sheet for one dish: the site's option groups + a qty stepper. */
function OptionSheet({
  item,
  photo,
  onClose,
  onAdd,
}: {
  item: MenuItem;
  photo: string;
  onClose: () => void;
  onAdd: (options: SelectedOption[], qty: number) => void;
}) {
  const [qty, setQty] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const chosen: SelectedOption[] = useMemo(() => {
    const out: SelectedOption[] = [];
    for (const g of item.option_groups ?? []) {
      for (const c of g.choices) {
        if (selected.has(`${g.name}::${c.name}`)) {
          out.push({
            group: g.name,
            name: c.name,
            price_delta_cents: c.price_delta_cents,
          });
        }
      }
    }
    return out;
  }, [selected, item]);

  const unitTotal =
    item.price_cents + chosen.reduce((s, o) => s + o.price_delta_cents, 0);

  function toggle(group: string, name: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      const key = `${group}::${name}`;
      if (next.has(key)) {
        next.delete(key);
      } else {
        // Pick-one groups: selecting a choice clears the group's others
        // (same rule as the storefront's DishPopup).
        const g = (item.option_groups ?? []).find((x) => x.name === group);
        if (g?.single) {
          for (const c of g.choices) next.delete(`${group}::${c.name}`);
        }
        next.add(key);
      }
      return next;
    });
  }

  return (
    <div className="kiosk-sheet-scrim" onClick={onClose} role="presentation">
      <div
        className="kiosk-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={item.name}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="kiosk-sheet-top">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={photo} alt={item.name} />
          <div>
            <h3>
              {item.number && <span className="kiosk-num">{item.number}</span>}
              {item.name}
            </h3>
            {item.description && <p>{item.description}</p>}
            <strong className="kiosk-sheet-price">
              {formatCents(item.price_cents)}
            </strong>
          </div>
          <button
            type="button"
            className="kiosk-sheet-close"
            onClick={onClose}
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        <div className="kiosk-sheet-groups">
          {(item.option_groups ?? []).map((g) => (
            <fieldset className="kiosk-group" key={g.name}>
              <legend>{g.name}</legend>
              {g.choices.map((c) => {
                const key = `${g.name}::${c.name}`;
                const on = selected.has(key);
                return (
                  <button
                    key={key}
                    type="button"
                    className={`kiosk-choice${on ? " on" : ""}`}
                    aria-pressed={on}
                    onClick={() => toggle(g.name, c.name)}
                  >
                    <span className={`kiosk-box${g.single ? " radio" : ""}`}>
                      {on ? "✓" : ""}
                    </span>
                    <span className="kiosk-choice-name">{c.name}</span>
                    {!c.hide_price && c.price_delta_cents !== 0 && (
                      <span className="kiosk-choice-price">
                        {c.price_delta_cents > 0 ? "+" : "−"}
                        {formatCents(Math.abs(c.price_delta_cents))}
                      </span>
                    )}
                  </button>
                );
              })}
            </fieldset>
          ))}
        </div>

        <div className="kiosk-sheet-foot">
          <div className="kiosk-stepper big">
            <button
              type="button"
              onClick={() => setQty((q) => Math.max(1, q - 1))}
              aria-label="One less"
            >
              −
            </button>
            <span>{qty}</span>
            <button
              type="button"
              onClick={() => setQty((q) => Math.min(50, q + 1))}
              aria-label="One more"
            >
              +
            </button>
          </div>
          <button
            type="button"
            className="kiosk-add-btn"
            onClick={() => onAdd(chosen, qty)}
          >
            Add · {formatCents(unitTotal * qty)}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Custom tip keypad: a big numeric pad over the bag screen. Digits
 * are entered as cents, exactly like the lock screen's PIN pad —
 * typing 2, 5, 0 means $2.50. The amount is clamped to the order
 * API's $1,000 maximum.
 */
function TipPad({
  initialCents,
  onCancel,
  onConfirm,
}: {
  initialCents: number;
  onCancel: () => void;
  onConfirm: (cents: number) => void;
}) {
  const [digits, setDigits] = useState(() =>
    initialCents > 0 ? String(initialCents) : ""
  );
  const cents = Math.min(parseInt(digits || "0", 10) || 0, 100_000);

  const pressDigit = (d: string) => {
    setDigits((prev) => {
      const next = (prev + d).replace(/^0+(?=\d)/, "");
      return next.length > 6 ? prev : next;
    });
  };

  const keys: { label: string; act: () => void; fn?: boolean }[] = [
    ...["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => ({
      label: d,
      act: () => pressDigit(d),
    })),
    {
      label: "Clear",
      fn: true,
      act: () => setDigits(""),
    },
    { label: "0", act: () => pressDigit("0") },
    {
      label: "⌫",
      fn: true,
      act: () => setDigits((p) => p.slice(0, -1)),
    },
  ];

  return (
    <div
      className="kiosk-tippad-scrim"
      onClick={onCancel}
      role="presentation"
    >
      <div
        className="kiosk-tippad"
        role="dialog"
        aria-modal="true"
        aria-label="Custom tip amount"
        onClick={(e) => e.stopPropagation()}
      >
        <span className="kiosk-tippad-label">Custom tip</span>
        <span className="kiosk-tippad-amount">{formatCents(cents)}</span>
        <div className="kiosk-tippad-grid">
          {keys.map((k) => (
            <button
              key={k.label}
              type="button"
              className={`kiosk-tippad-btn${k.fn ? " fn" : ""}`}
              onClick={k.act}
              aria-label={k.fn ? k.label : `Digit ${k.label}`}
            >
              {k.label}
            </button>
          ))}
        </div>
        <div className="kiosk-tippad-actions">
          <button
            type="button"
            className="kiosk-tippad-cancel"
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className="kiosk-tippad-confirm"
            disabled={cents <= 0}
            onClick={() => onConfirm(cents)}
          >
            Add tip
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Device-lock screen: the ONLY thing a locked browser ever sees.
 * A big numeric PIN pad; entering the 6-digit staff code POSTs to
 * /api/kiosk/unlock, which sets the device cookie on success. A wrong
 * code shakes, clears and says so. No menu data is rendered here.
 */
function LockScreen({ onUnlocked }: { onUnlocked: () => void }) {
  const [pin, setPin] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [shakeKey, setShakeKey] = useState(0);

  const submit = async (value: string) => {
    setBusy(true);
    try {
      const res = await fetch("/api/kiosk/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pin: value }),
      });
      if (!res.ok) throw new Error("wrong code");
      onUnlocked();
    } catch {
      setError(true);
      setShakeKey((k) => k + 1);
      setPin("");
      setBusy(false);
    }
  };

  const pressDigit = (d: string) => {
    if (busy || pin.length >= 6) return;
    setError(false);
    const next = pin + d;
    setPin(next);
    if (next.length === 6) void submit(next);
  };

  const keys: { label: string; act: () => void; fn?: boolean }[] = [
    ...["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => ({
      label: d,
      act: () => pressDigit(d),
    })),
    {
      label: "Clear",
      fn: true,
      act: () => {
        if (!busy) {
          setError(false);
          setPin("");
        }
      },
    },
    { label: "0", act: () => pressDigit("0") },
    {
      label: "⌫",
      fn: true,
      act: () => {
        if (!busy) {
          setError(false);
          setPin((p) => p.slice(0, -1));
        }
      },
    },
  ];

  return (
    <div className="kiosk-lock">
      <span className="kiosk-brand">MADINAH MARKET</span>
      <h1 className="kiosk-lock-title">Madinah Market Kiosk</h1>
      <p className="kiosk-lock-text">
        This kiosk is locked.
        <br />
        Staff: enter the unlock code.
      </p>
      <div
        key={shakeKey}
        className={`kiosk-pin-dots${shakeKey > 0 ? " shake" : ""}`}
        aria-hidden="true"
      >
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <span
            key={i}
            className={`kiosk-pin-dot${i < pin.length ? " filled" : ""}`}
          />
        ))}
      </div>
      <p className="kiosk-lock-error" role="alert">
        {error ? "Wrong code — try again." : " "}
      </p>
      <div className="kiosk-pad">
        {keys.map((k) => (
          <button
            key={k.label}
            type="button"
            className={`kiosk-pad-btn${k.fn ? " fn" : ""}`}
            onClick={k.act}
            disabled={busy}
            aria-label={k.fn ? k.label : `Digit ${k.label}`}
          >
            {k.label}
          </button>
        ))}
      </div>
    </div>
  );
}
