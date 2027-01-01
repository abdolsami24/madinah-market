"use client";

// Kiosk mode (2026-11-28) — the counter self-order panel, designed
// PORTRAIT-FIRST for the iPad in the Square stand on the counter
// (~820×1180 CSS px): a full-screen photo attract screen with a big
// "Tap to Order" headline (the Square attract screen's spirit), a
// category rail + big touch cards, a bottom-sheet option picker, a
// full-screen bag review and a confirmation screen with a giant
// order number. Everything is a large touch target; nothing here
// links to /admin, /kitchen or /account — pickup + pay at the counter
// only. The bag screen offers an optional tip (preset $ buttons or a
// custom keypad amount, default: no tip), collected at the counter
// with the total.
//
// CHECK-IN (2026-11-28, owner-approved): a customer may OPTIONALLY
// check in with JUST their phone number — no password, no SMS code,
// no Supabase Phone provider (the owner's "easiest way" call). The
// server (POST /api/kiosk/checkin, device-locked) finds or opens
// their account and issues a short-lived signed token (15 minutes,
// lib/kioskCheckin.ts) that this component keeps in memory only.
// An account may carry a self-created 4-digit code: then check-in
// returns only a 2-minute pending token and the PIN pad here trades
// it (POST /api/kiosk/verify-pin) for the full token; after a
// code-less check-in, a skippable screen offers to create the code
// (POST /api/kiosk/set-pin). The code itself is never stored —
// only a scrypt hash server-side (lib/kioskPin.ts).
// The order then attaches to their account, earns loyalty points
// and offers one-tap reorder of their last 3 orders (validated
// server-side by /api/kiosk/me). Guest ordering is unchanged, and
// EVERY reset (idle, post-confirmation, Start over) discards the
// token, so the next person at the counter never sees the previous
// one's account.
//
// Prices shown here are display-only: POST /api/kiosk/order rebuilds
// and re-prices the order server-side before saving it.

import { useEffect, useMemo, useRef, useState } from "react";
import { formatCents, type MenuItem } from "@/lib/menu";
import { displayDrinkLabel } from "@/lib/drinkLabel";
import { optionsSignature, type SelectedOption } from "@/lib/menuOptions";
import { computeServiceFeeCents, type ServiceFeeConfig } from "@/lib/feePricing";
import { taxFor } from "@/lib/pricing";
import { KIOSK_ATTRACT_AD } from "@/lib/kioskAttractAd";
import { monthlyOrderNumberValue } from "@/lib/orderNumber";
import CompleteMeal from "./CompleteMeal";
import FreeSodaPromo from "./FreeSodaPromo";
import { freeSodaName, freeSodaState, promoEligibleSubtotalCents, WELCOME_SODA_MIN_CENTS, WELCOME_SODA_NAME } from "@/lib/promo";
import { completeMealItems } from "@/lib/upsell";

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

type Screen = "attract" | "order" | "done" | "paying" | "payerror";

/** A checked-in customer, as /api/kiosk/me reports them. */
interface CheckInUser {
  name: string;
  points: number | null;
  welcomeEligible: boolean;
}

/** One reorderable line, already validated + re-priced server-side. */
interface RecentOrderLine {
  id: string;
  qty: number;
  options: SelectedOption[];
}

interface RecentOrder {
  id: number;
  created_at: string;
  total_cents: number;
  lines: RecentOrderLine[];
  skipped: string[];
}

const IDLE_MS = 20_000; // walk-away reset while ordering — 20s, matching Flash Order (owner, 2026-11-28)
const DONE_MS = 15_000; // confirmation screen lifetime
const ATTRACT_ROTATE_MS = 5_000;
const PAY_WAIT_MS = 120_000; // card-payment waiting screen lifetime (matches the Terminal checkout deadline)
const PAY_POLL_MS = 2_500; // pay-status poll interval while waiting
const PAY_ERROR_MS = 9_000; // payment-problem screen lifetime before reset

export default function Kiosk({
  menu,
  categories,
  photos,
  attractPhotos,
  unavailableIds,
  serviceFee,
  squareConfigured = false,
}: {
  menu: MenuItem[];
  categories: string[];
  photos: Record<string, string>;
  attractPhotos: string[];
  unavailableIds: string[];
  serviceFee: ServiceFeeConfig;
  /** True once Square is fully configured (token + location +
   *  paired Terminal): the kiosk is then CARD ONLY — the bag button
   *  says "Pay by card" and no pay-at-counter wording appears. */
  squareConfigured?: boolean;
}) {
  const [screen, setScreen] = useState<Screen>("attract");
  const [category, setCategory] = useState<string>(categories[0] ?? "");
  const [cart, setCart] = useState<CartLine[]>([]);
  const [sheetItem, setSheetItem] = useState<MenuItem | null>(null);
  const [bagOpen, setBagOpen] = useState(false);
  const [tipCents, setTipCents] = useState(0);
  const [giftCode, setGiftCode] = useState("");
  const [tipIsCustom, setTipIsCustom] = useState(false);
  const [tipPadOpen, setTipPadOpen] = useState(false);
  const [name, setName] = useState("");
  const [placing, setPlacing] = useState(false);
  // Synchronous double-tap guard (state may not re-render between
  // two fast taps; a second POST would create a second order and,
  // on the card path, a second Terminal checkout).
  const placingRef = useRef(false);
  const [placeError, setPlaceError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState<{
    id: number;
    /** Monthly display number — card-paid orders only; pay-at-counter
     *  orders fall back to the internal id. */
    monthly_key?: string | null;
    monthly_number?: number | null;
    total: number;
    /** Full order total (before any gift-card tender) — loyalty
     *  earns on this, not on the card amount due. */
    orderTotal?: number;
    /** True when the order was paid by card on the Terminal (the
     *  confirmation then says Paid, not pay-at-the-counter). */
    paid?: boolean;
  } | null>(null);
  // Square card payment in flight: the order exists server-side as
  // unpaid and the Terminal is waiting for the customer's card.
  const [paying, setPaying] = useState<{
    id: number;
    /** Amount due on the Terminal (after gift tender). */
    total: number;
    /** Full order total — loyalty earns on this. */
    orderTotal?: number;
    payToken?: string;
  } | null>(
    null
  );
  const [paySecondsLeft, setPaySecondsLeft] = useState(0);
  const [payError, setPayError] = useState<string | null>(null);
  const [attractIdx, setAttractIdx] = useState(0);
  const [lockState, setLockState] = useState<"checking" | "locked" | "unlocked">(
    "checking"
  );
  const [checkIn, setCheckIn] = useState<CheckInUser | null>(null);
  const [recentOrders, setRecentOrders] = useState<RecentOrder[]>([]);
  const [checkInOpen, setCheckInOpen] = useState(false);
  const [pinScreen, setPinScreen] = useState<"create" | "change" | null>(null);
  const [pendingReorder, setPendingReorder] = useState<RecentOrder | null>(null);
  const [reorderNote, setReorderNote] = useState<string | null>(null);
  const lastActivityRef = useRef<number>(Date.now());
  // True while a Cancel request is in flight: the pay poll / countdown
  // must not also move the screen (cancelled-vs-paid race).
  const cancelInFlightRef = useRef(false);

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

  // ---- Check-in session -------------------------------------------------
  // The check-in token lives in this state and NOWHERE else (memory
  // only — a page reload is a sign-out). It is presented as a Bearer
  // token to /api/kiosk/me and /api/kiosk/order, which verify its
  // signature + 15-minute expiry server-side.

  const [checkinToken, setCheckinToken] = useState<string | null>(null);

  /** Loads name/points/recent orders for a check-in token. */
  const loadMe = async (token: string): Promise<boolean> => {
    try {
      const res = await fetch("/api/kiosk/me", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return false;
      const d = (await res.json()) as {
        name?: string | null;
        points_balance?: number | null;
        welcome_soda_eligible?: boolean;
        recent_orders?: RecentOrder[];
      };
      const displayName = d.name?.trim() || "friend";
      setCheckIn({ name: displayName, points: d.points_balance ?? null, welcomeEligible: d.welcome_soda_eligible === true });
      setRecentOrders(d.recent_orders ?? []);
      // Prefill the order name once — the kitchen calls this name out.
      if (displayName !== "friend") {
        setName((prev) => prev || displayName.split(" ")[0].slice(0, 40));
      }
      return true;
    } catch {
      return false;
    }
  };

  /** Signs the customer out: discard the token, clear check-in state. */
  const signOutCustomer = () => {
    setGiftCode("");
    setName("");
    setCheckinToken(null);
    setCheckIn(null);
    setRecentOrders([]);
    setCheckInOpen(false);
    setPinScreen(null);
    setPendingReorder(null);
    setReorderNote(null);
  };

  const unavailable = useMemo(() => new Set(unavailableIds), [unavailableIds]);
  const photoOf = (m: MenuItem) => photos[m.id] ?? m.image;
  const itemsInCategory = useMemo(
    () => menu.filter((m) => m.category === category),
    [menu, category]
  );
  const cartCount = cart.reduce((s, l) => s + l.qty, 0);
  const subtotal = cart.reduce((s, l) => s + l.unit_cents * l.qty, 0);
  const promoSubtotal = promoEligibleSubtotalCents(
    cart.map((l) => ({ id: l.id, line_total_cents: l.unit_cents * l.qty }))
  );
  const serviceFeeCents = computeServiceFeeCents(subtotal, serviceFee);
  const taxCents = taxFor(subtotal);
  const total = subtotal + serviceFeeCents + taxCents + tipCents;

  const resetAll = () => {
    setCart([]);
    setSheetItem(null);
    setBagOpen(false);
    setTipCents(0);
    setGiftCode("");
    setTipIsCustom(false);
    setTipPadOpen(false);
    setName("");
    setPlaceError(null);
    setConfirmed(null);
    setPaying(null);
    setPayError(null);
    setCategory(categories[0] ?? "");
    setScreen("attract");
    // Privacy: a checked-in customer is signed out on EVERY reset —
    // idle walk-away, post-confirmation and Start over all land here —
    // so the next customer never sees the previous account.
    signOutCustomer();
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
    if (screen === "attract" && (checkIn || checkInOpen || pinScreen)) {
      const t = setInterval(() => {
        if (Date.now() - lastActivityRef.current > IDLE_MS) resetAll();
      }, 1000);
      return () => clearInterval(t);
    }
    if (screen !== "order") return;
    const t = setInterval(() => {
      if (Date.now() - lastActivityRef.current > IDLE_MS) resetAll();
    }, 1000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen, checkIn, checkInOpen, pinScreen]);

  // Confirmation auto-reset.
  useEffect(() => {
    if (screen !== "done") return;
    const t = setTimeout(resetAll, DONE_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen]);

  // Payment-problem screen auto-reset.
  useEffect(() => {
    if (screen !== "payerror") return;
    const t = setTimeout(resetAll, PAY_ERROR_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen]);

  /** Ends a Terminal payment from the kiosk side (Cancel button or
   *  the waiting countdown running out): tells the server to cancel
   *  the checkout and clear the order. Best-effort — the server also
   *  clears on its own when Square reports the checkout dead. */
  const cancelPayment = async (
    orderId: number,
    payToken?: string
  ): Promise<{ pending?: boolean; already_paid?: boolean } | null> => {
    try {
      const res = await fetch("/api/kiosk/pay-cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ order_id: orderId, pay_token: payToken }),
      });
      if (!res.ok) return null;
      return (await res.json().catch(() => null)) as {
        pending?: boolean;
        already_paid?: boolean;
      } | null;
    } catch {
      // Unknown final state — callers must NOT send the customer back
      // to the bag to pay again while this checkout may still land.
      return null;
    }
  };

  // Card-payment waiting: poll the payment status and run the
  // 120-second countdown. Paid → the normal confirmation screen.
  // Cancelled at the Terminal → the problem screen. Countdown over →
  // cancel at Square, then the problem screen (order at the counter).
  useEffect(() => {
    if (screen !== "paying" || !paying) return;
    let alive = true;
    const startedAt = Date.now();
    setPaySecondsLeft(Math.ceil(PAY_WAIT_MS / 1000));

    const tick = setInterval(() => {
      const left = Math.max(
        0,
        Math.ceil((PAY_WAIT_MS - (Date.now() - startedAt)) / 1000)
      );
      if (alive) setPaySecondsLeft(left);
      if (left <= 0) {
        clearInterval(tick);
        clearInterval(poll);
        void cancelPayment(paying.id, paying.payToken).then((result) => {
          if (!alive) return;
          if (result?.already_paid) {
            setConfirmed({ id: paying.id, total: paying.total, orderTotal: paying.orderTotal, paid: true });
            setPaying(null);
            setGiftCode("");
            setScreen("done");
            return;
          }
          setPaying(null);
          setGiftCode("");
          setPayError(
            "That took too long — please order at the counter."
          );
          setScreen("payerror");
        });
      }
    }, 500);

    const poll = setInterval(async () => {
      try {
        const res = await fetch(
          `/api/kiosk/pay-status?order=${paying.id}&token=${encodeURIComponent(paying.payToken ?? "")}`
        );
        const d = (await res.json().catch(() => null)) as {
          pay_status?: string;
          monthly_key?: string | null;
          monthly_number?: number | null;
        } | null;
        if (!alive || !d || cancelInFlightRef.current) return;
        if (d.pay_status === "paid") {
          clearInterval(tick);
          clearInterval(poll);
          setConfirmed({
            id: paying.id,
            monthly_key: d.monthly_key ?? null,
            monthly_number: d.monthly_number ?? null,
            total: paying.total,
            orderTotal: paying.orderTotal,
            paid: true,
          });
          setPaying(null);
          setGiftCode("");
          setScreen("done");
        } else if (d.pay_status === "cancelled") {
          clearInterval(tick);
          clearInterval(poll);
          setPaying(null);
          setGiftCode("");
          setPayError(
            "The card payment was cancelled — please order at the counter."
          );
          setScreen("payerror");
        }
      } catch {
        // A failed poll says nothing about the payment — keep
        // waiting for the next one (or the countdown).
      }
    }, PAY_POLL_MS);

    return () => {
      alive = false;
      clearInterval(tick);
      clearInterval(poll);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen, paying]);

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

  /**
   * Loads a past order's validated lines into the bag, priced from
   * TODAY's menu (the server already re-validated and re-priced the
   * options in /api/kiosk/me; the base price comes from the same menu
   * this page renders). Dropped dishes were reported by the server in
   * `skipped` and are announced here, never silently swallowed.
   */
  const applyReorder = (order: RecentOrder) => {
    const byKey = new Map<string, CartLine>();
    for (const l of order.lines) {
      const item = menu.find((m) => m.id === l.id);
      if (!item) continue; // server validated it — belt and braces
      const key = `${l.id}||${optionsSignature(l.options)}`;
      const existing = byKey.get(key);
      if (existing) {
        existing.qty = Math.min(50, existing.qty + l.qty);
        continue;
      }
      byKey.set(key, {
        key,
        id: l.id,
        name: item.name,
        photo: photoOf(item),
        unit_cents:
          item.price_cents +
          l.options.reduce((s, o) => s + o.price_delta_cents, 0),
        options: l.options,
        qty: Math.min(50, l.qty),
      });
    }
    setCart([...byKey.values()]);
    setTipCents(0);
    setTipIsCustom(false);
    setPendingReorder(null);
    setReorderNote(
      order.skipped.length > 0
        ? `Added your order — but ${order.skipped.join(", ")} ${
            order.skipped.length === 1 ? "isn't" : "aren't"
          } available today, so we left ${
            order.skipped.length === 1 ? "it" : "them"
          } out.`
        : "Added your order — check it over, then place it when ready."
    );
  };

  /** Reorder tap: straight into an empty bag; confirm before replacing. */
  const requestReorder = (order: RecentOrder) => {
    if (cart.length > 0) {
      setPendingReorder(order);
    } else {
      applyReorder(order);
    }
  };

  const placeOrder = async () => {
    if (cart.length === 0 || placing || placingRef.current) return;
    placingRef.current = true;
    setPlacing(true);
    setPlaceError(null);
    try {
      // Checked in? Attach the account so the order earns points. The
      // token rides in the header only — the server verifies it and a
      // stale one comes back 401 (handled below), never a guest order.
      const token = checkIn ? checkinToken : null;
      const res = await fetch("/api/kiosk/order", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          items: cart.map((l) => ({
            id: l.id,
            qty: l.qty,
            options: l.options.map((o) => ({ group: o.group, name: o.name })),
          })),
          customer_name: name.trim() || undefined,
          tip_cents: tipCents,
          ...(giftCode.trim() ? { gift_card_code: giftCode.trim() } : {}),
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        order_id?: number;
        total_cents?: number;
        error?: string;
        pay_status?: string;
        pay_failed?: boolean;
        monthly_key?: string | null;
        monthly_number?: number | null;
        pay_token?: string;
      } | null;
      if (data?.pay_failed) {
        // Square could not even start the payment (Terminal
        // unreachable) — the order was parked server-side and never
        // reached the kitchen. Problem screen, then auto-reset.
        setGiftCode("");
        setPayError(
          data.error ||
            "Card payment isn't working right now — please order at the counter."
        );
        setScreen("payerror");
        return;
      }
      if (res.status === 401) {
        // The check-in session died between check-in and ordering.
        // The order was NOT placed — drop the stale session and say
        // so plainly; the bag is untouched so they can retry at once.
        signOutCustomer();
        throw new Error(
          "Your check-in expired, so this order wasn't placed. Please check in again — or place it as a guest."
        );
      }
      if (!res.ok || !data?.ok || typeof data.order_id !== "number") {
        throw new Error(
          data?.error || "Something went wrong — please ask at the counter."
        );
      }
      if (data.pay_status === "awaiting") {
        // Card path: the order is saved unpaid and the Terminal is
        // waiting for the customer's card. The waiting screen polls
        // until Square reports the payment (or the countdown ends).
        setPaying({
          id: data.order_id,
          total: (data as { due_cents?: number }).due_cents ?? data.total_cents ?? total,
          orderTotal: data.total_cents ?? total,
          payToken: data.pay_token,
        });
        setScreen("paying");
        return;
      }
      setGiftCode("");
      setConfirmed({
        id: data.order_id,
        monthly_key: data.monthly_key ?? null,
        monthly_number: data.monthly_number ?? null,
        total: data.total_cents ?? total,
        orderTotal: data.total_cents ?? total,
        paid: data.pay_status === "paid",
      });
      setScreen("done");
    } catch (err) {
      setPlaceError(
        err instanceof Error
          ? err.message
          : "Something went wrong — please ask at the counter."
      );
    } finally {
      placingRef.current = false;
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
        <div className="kiosk-attract-wrap">
          <button
            type="button"
            className="kiosk-attract"
            onClick={() => {
              bumpActivity();
              setScreen("order");
            }}
            aria-label="Tap to order"
          >
            {/* Owner ad artwork fills the top; navy space below holds
                the flashing Tap to Order + website (2026-12-12). */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              className="kiosk-attract-ad"
              src={KIOSK_ATTRACT_AD}
              alt=""
            />
            <span className="kiosk-attract-copy">
              <span className="kiosk-tap">Tap to Order</span>
              <span className="kiosk-attract-site">
                www.denverhalal.com
              </span>
            </span>
          </button>
          {checkIn ? (
            <span className="kiosk-attract-chip">
              ⭐ {checkIn.name}
              {checkIn.points !== null ? ` · ${checkIn.points} pts` : ""}
            </span>
          ) : (
            <button
              type="button"
              className="kiosk-checkin-btn"
              onClick={() => {
                bumpActivity();
                setCheckInOpen(true);
              }}
            >
              ⭐ Check in for rewards
            </button>
          )}
        </div>
      )}

      {lockState === "unlocked" && checkInOpen && !checkIn && (
        <CheckInPanel
          onClose={() => setCheckInOpen(false)}
          onCheckedIn={async (token, info, needsPinOffer) => {
            setCheckinToken(token);
            setCheckIn({
              name: info.name?.trim() || "friend",
              points: info.points,
              // Refreshed from /api/kiosk/me by loadMe right below.
              welcomeEligible: false,
            });
            if (info.name?.trim()) {
              setName(
                (prev) => prev || info.name!.trim().split(" ")[0].slice(0, 40)
              );
            }
            // Refresh from /me: canonical name + points + recent orders.
            await loadMe(token);
            setCheckInOpen(false);
            // Checked in without a code? Offer to create one for next
            // time (skippable — the SetPinScreen has Skip).
            if (needsPinOffer) setPinScreen("create");
          }}
        />
      )}

      {lockState === "unlocked" && pinScreen && checkinToken && (
        <SetPinScreen
          token={checkinToken}
          mode={pinScreen}
          onDone={() => setPinScreen(null)}
        />
      )}

      {lockState === "unlocked" && screen === "order" && (
        <div className="kiosk-order">
          <header className="kiosk-head">
            <div className="kiosk-head-brand">
              <span className="kiosk-head-name">MADINAH MARKET</span>
              <span className="kiosk-head-sub">{squareConfigured ? "Pickup · Pay by card" : "Pickup · Pay at the counter"}</span>
            </div>
            {checkIn && (
              <div className="kiosk-user-chip">
                <span>
                  ⭐ {checkIn.name}
                  {checkIn.points !== null ? ` · ${checkIn.points} pts` : ""}
                </span>
                <button
                  type="button"
                  className="kiosk-chip-out"
                  onClick={signOutCustomer}
                >
                  Sign out
                </button>
              </div>
            )}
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
              disabled={
                cartCount === 0 && !(checkIn && recentOrders.length > 0)
              }
              onClick={() => setBagOpen(true)}
            >
              {cartCount === 0 && checkIn && recentOrders.length > 0
                ? "Your orders ⭐"
                : "Review order →"}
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
              {!checkIn ? (
                <button
                  type="button"
                  className="kiosk-bag-checkin"
                  onClick={() => setCheckInOpen(true)}
                >
                  ⭐ Check in for rewards — earn points on this order
                </button>
              ) : (
                <div className="kiosk-bag-account">
                  <div className="kiosk-bag-account-head">
                    <span>
                      ⭐ Checked in as <strong>{checkIn.name}</strong>
                      {checkIn.points !== null
                        ? ` · ${checkIn.points} pts`
                        : ""}
                    </span>
                    <span className="kiosk-bag-account-btns">
                      <button
                        type="button"
                        className="kiosk-chip-out ghost"
                        onClick={() => setPinScreen("change")}
                      >
                        🔑 Code
                      </button>
                      <button
                        type="button"
                        className="kiosk-chip-out"
                        onClick={signOutCustomer}
                      >
                        Sign out
                      </button>
                    </span>
                  </div>
                  {recentOrders.length > 0 && (
                    <div className="kiosk-recent">
                      <span className="kiosk-recent-title">
                        Your recent orders — tap to reorder
                      </span>
                      {recentOrders.map((o) => (
                        <div className="kiosk-recent-card" key={o.id}>
                          <div className="kiosk-recent-main">
                            <strong>
                              {new Date(o.created_at).toLocaleDateString(
                                "en-US",
                                { month: "short", day: "numeric" }
                              )}{" "}
                              · {formatCents(o.total_cents)}
                            </strong>
                            <span>
                              {o.lines
                                .map((l) => {
                                  const item = menu.find((m) => m.id === l.id);
                                  return `${l.qty} × ${item?.name ?? "Item"}`;
                                })
                                .join(" · ")}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="kiosk-recent-btn"
                            onClick={() => requestReorder(o)}
                          >
                            Reorder
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  {reorderNote && (
                    <p className="kiosk-reorder-note" role="status">
                      {reorderNote}
                    </p>
                  )}
                  {cart.length === 0 && (
                    <p className="kiosk-bag-empty-note">
                      Your bag is empty — add something from the menu, or
                      reorder a favorite above.
                    </p>
                  )}
                </div>
              )}
              <div className="kiosk-bag-lines">
                {cart.map((l) => (
                  <div className="kiosk-bag-line" key={l.key}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={l.photo} alt="" />
                    <div className="kiosk-bag-line-main">
                      <strong>{l.name}</strong>
                      {l.options.length > 0 && (
                        <span className="kiosk-bag-opts">
                          {l.options.map((o) => displayDrinkLabel(o.name)).join(" · ")}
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
              {cart.length > 0 && !unavailable.has("can-soda") && (
                <FreeSodaPromo
                  subtotalCents={promoSubtotal}
                  welcomeSubtotalCents={subtotal}
                  welcomeEligible={checkIn ? checkIn.welcomeEligible : null}
                  welcomeGuest={!checkIn}
                />
              )}
              {cart.length > 0 && (
                <CompleteMeal
                  items={completeMealItems(menu, cart, unavailable, (promoSubtotal >= 5000 || (checkIn?.welcomeEligible === true && subtotal >= WELCOME_SODA_MIN_CENTS)) && !unavailable.has("can-soda"))}
                  photoOf={photoOf}
                  onAdd={(item) => {
                    bumpActivity();
                    addLine(item, [], 1);
                  }}
                />
              )}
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
                {freeSodaState(promoSubtotal) === "earned" && !unavailable.has("can-soda") && (
                  <div>
                    <span>🥤 {freeSodaName(promoSubtotal)}</span>
                    <span>$0.00</span>
                  </div>
                )}
                {checkIn?.welcomeEligible && subtotal >= WELCOME_SODA_MIN_CENTS && !unavailable.has("can-soda") && (
                  <div>
                    <span>🥤 {WELCOME_SODA_NAME}</span>
                    <span>$0.00</span>
                  </div>
                )}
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
                <p className="kiosk-bag-note">
                  {squareConfigured
                    ? "Pay by card on the terminal."
                    : "Pay at the counter — cash or card."}
                </p>
              </div>
              <label className="kiosk-name">
                <span>🎁 Gift card code (optional)</span>
                <input type="text" value={giftCode} placeholder="MADINAH-XXXX-XXXX-XXXX-XXXX"
                  onChange={(e) => setGiftCode(e.target.value.slice(0, 40))} autoComplete="off" />
              </label>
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
                {placing
                  ? squareConfigured
                    ? "Starting card payment…"
                    : "Sending to the kitchen…"
                  : squareConfigured
                    ? "Pay by card →"
                    : "Place order →"}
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

          {pendingReorder && (
            <div className="kiosk-panel-scrim" role="presentation">
              <div
                className="kiosk-panel"
                role="dialog"
                aria-modal="true"
                aria-label="Replace your bag?"
              >
                <h3 className="kiosk-panel-title">Replace your bag?</h3>
                <p className="kiosk-panel-text">
                  Your bag already has items in it. Reordering will replace
                  them with that past order.
                </p>
                <div className="kiosk-panel-actions">
                  <button
                    type="button"
                    className="kiosk-panel-ghost"
                    onClick={() => setPendingReorder(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="kiosk-panel-primary"
                    onClick={() => applyReorder(pendingReorder)}
                  >
                    Replace my bag
                  </button>
                </div>
              </div>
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
          <p className="kiosk-done-number">{monthlyOrderNumberValue(confirmed)}</p>
          {confirmed.paid ? (
            <p className="kiosk-done-text">
              Paid — thank you!
              <br />
              We&apos;re making it now. Listen for your number.
            </p>
          ) : (
            <p className="kiosk-done-text">
              We&apos;re making it now.
              <br />
              Please pay <strong>{formatCents(confirmed.total)}</strong> at the
              counter and listen for your number.
            </p>
          )}
{/* Loyalty earns 1 point per $2 of the full order total
              (lib/points.ts EARN_CENTS_PER_POINT) — the old /100
              promised double the points actually awarded. */}
          {checkIn &&
            Math.floor((confirmed.orderTotal ?? confirmed.total) / 200) > 0 && (
              <p className="kiosk-done-points">
                ⭐ {checkIn.name}, you earned{" "}
                {Math.floor((confirmed.orderTotal ?? confirmed.total) / 200)}{" "}
                points on this order!
              </p>
            )}
          <button type="button" className="kiosk-done-btn" onClick={resetAll}>
            Done
          </button>
          <span className="kiosk-done-bar" aria-hidden="true" />
        </div>
      )}

      {lockState === "unlocked" && screen === "paying" && paying && (
        <div className="kiosk-done kiosk-paying">
          <span className="kiosk-done-check" aria-hidden="true">
            💳
          </span>
          <p className="kiosk-done-label">Your order</p>
          <p className="kiosk-pay-total">{formatCents(paying.total)}</p>
          <p className="kiosk-done-text">
            Please tap or insert your card
            <br />
            on the card terminal.
          </p>
          <p className="kiosk-pay-count" aria-live="polite">
            {paySecondsLeft} seconds left
          </p>
          <button
            type="button"
            className="kiosk-done-btn kiosk-pay-cancel"
            onClick={async () => {
              if (cancelInFlightRef.current) return;
              cancelInFlightRef.current = true;
              const orderId = paying.id;
              const totalDue = paying.total;
              const orderTotal = paying.orderTotal;
              const result = await cancelPayment(orderId, paying.payToken);
              cancelInFlightRef.current = false;
              // The gift code never survives a cancel, whichever way
              // it settles — the next customer must never see it, and
              // a restored balance is re-entered by its owner.
              setGiftCode("");
              if (result?.already_paid) {
                // Card landed before the cancel: this IS a paid order.
                setConfirmed({ id: orderId, total: totalDue, orderTotal, paid: true });
                setPaying(null);
                setScreen("done");
                return;
              }
              if (!result || result.pending) {
                // Square has not confirmed the checkout is dead (or
                // the request failed): do NOT return to the bag —
                // paying again could double-charge / double-redeem.
                setPaying(null);
                setPayError(
                  "We couldn't confirm that payment was cancelled — please order at the counter."
                );
                setScreen("payerror");
                return;
              }
              // Confirmed cancelled (gift restored server-side): back
              // to the bag — every item is still in it, code cleared.
              setPaying(null);
              setBagOpen(true);
              setScreen("order");
            }}
          >
            Cancel
          </button>
        </div>
      )}

      {lockState === "unlocked" && screen === "payerror" && (
        <div className="kiosk-done kiosk-payerror">
          <span className="kiosk-done-check kiosk-payerror-icon" aria-hidden="true">
            !
          </span>
          <p className="kiosk-done-text">
            {payError ??
              "Something went wrong — please order at the counter."}
          </p>
          <button type="button" className="kiosk-done-btn" onClick={resetAll}>
            Start over
          </button>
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

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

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
            {item.description && <p>{displayDrinkLabel(item.description)}</p>}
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
                    <span className="kiosk-choice-name">{displayDrinkLabel(c.name)}</span>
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
 * Check-in panel: phone pad first, then — only when the account has
 * a self-created 4-digit code — a PIN pad. POST /api/kiosk/checkin
 * (device-locked) finds or opens the account: no code on file → a
 * full check-in token comes straight back; code on file → only a
 * 2-minute pending token, and POST /api/kiosk/verify-pin exchanges
 * it (code + pending token) for the full token. Wrong codes shake
 * and clear, the server counts attempts inside the pending token
 * (5 max), and "Continue as guest" is visible on every step. Every
 * failure is a plain sentence — never a raw server error.
 */
function CheckInPanel({
  onClose,
  onCheckedIn,
}: {
  onClose: () => void;
  onCheckedIn: (
    token: string,
    info: { name: string | null; points: number | null },
    needsPinOffer: boolean
  ) => void | Promise<void>;
}) {
  const [step, setStep] = useState<"phone" | "pin">("phone");
  const [digits, setDigits] = useState("");
  const [pendingToken, setPendingToken] = useState<string | null>(null);
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [shakeKey, setShakeKey] = useState(0);

  const pretty = (() => {
    const a = digits.slice(0, 3);
    const b = digits.slice(3, 6);
    const c = digits.slice(6, 10);
    if (digits.length <= 3) return digits ? `(${a}` : "(555) 123-4567";
    if (digits.length <= 6) return `(${a}) ${b}`;
    return `(${a}) ${b}-${c}`;
  })();

  const pressDigit = (d: string) => {
    setError(null);
    setDigits((prev) => (prev.length >= 10 ? prev : prev + d));
  };
  const phoneKeys: { label: string; act: () => void; fn?: boolean }[] = [
    ...["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => ({
      label: d,
      act: () => pressDigit(d),
    })),
    { label: "Clear", fn: true, act: () => setDigits("") },
    { label: "0", act: () => pressDigit("0") },
    { label: "⌫", fn: true, act: () => setDigits((p) => p.slice(0, -1)) },
  ];

  const submitPhone = async () => {
    if (digits.length !== 10 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/kiosk/checkin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: `+1${digits}` }),
      });
      const d = (await res.json().catch(() => null)) as {
        pin_state?: string;
        pending_token?: string;
        token?: string;
        name?: string | null;
        points?: number | null;
      } | null;
      if (!res.ok) {
        setError(
          res.status === 400
            ? "That number doesn't look right — please check it and try again."
            : "Check-in isn't available yet — please continue as guest."
        );
        return;
      }
      if (d?.pin_state === "required" && d.pending_token) {
        // This account has a code — ask for it before anything else.
        setPendingToken(d.pending_token);
        setPin("");
        setStep("pin");
        return;
      }
      if (d?.token) {
        await onCheckedIn(
          d.token,
          { name: d.name ?? null, points: d.points ?? null },
          true // no code on file → offer to create one
        );
        return;
      }
      setError("Check-in isn't available yet — please continue as guest.");
    } catch {
      setError("Check-in isn't available yet — please continue as guest.");
    } finally {
      setBusy(false);
    }
  };

  const submitPin = async (value: string) => {
    if (!pendingToken || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/kiosk/verify-pin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pending_token: pendingToken, pin: value }),
      });
      const d = (await res.json().catch(() => null)) as {
        token?: string;
        name?: string | null;
        points?: number | null;
        pending_token?: string | null;
        error?: string;
      } | null;
      if (res.ok && d?.token) {
        await onCheckedIn(
          d.token,
          { name: d.name ?? null, points: d.points ?? null },
          false // already has a code
        );
        return;
      }
      // Wrong code (or the door closed): shake, clear, and swap in
      // the fresh pending token while attempts remain.
      setShakeKey((k) => k + 1);
      setPin("");
      if (d?.pending_token) setPendingToken(d.pending_token);
      setError(d?.error || "That code didn't match — please try again.");
    } catch {
      setShakeKey((k) => k + 1);
      setPin("");
      setError("Something went wrong — please try again, or continue as guest.");
    } finally {
      setBusy(false);
    }
  };

  const pressPinDigit = (d: string) => {
    if (busy || pin.length >= 4) return;
    setError(null);
    const next = pin + d;
    setPin(next);
    if (next.length === 4) void submitPin(next);
  };
  const pinKeys: { label: string; act: () => void; fn?: boolean }[] = [
    ...["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => ({
      label: d,
      act: () => pressPinDigit(d),
    })),
    {
      label: "Clear",
      fn: true,
      act: () => {
        if (!busy) {
          setError(null);
          setPin("");
        }
      },
    },
    { label: "0", act: () => pressPinDigit("0") },
    {
      label: "⌫",
      fn: true,
      act: () => {
        if (!busy) {
          setError(null);
          setPin((p) => p.slice(0, -1));
        }
      },
    },
  ];

  return (
    <div className="kiosk-panel-scrim" onClick={onClose} role="presentation">
      <div
        className="kiosk-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Check in for rewards"
        onClick={(e) => e.stopPropagation()}
      >
        {step === "phone" ? (
          <>
            <h3 className="kiosk-panel-title">⭐ Check in for rewards</h3>
            <p className="kiosk-panel-text">
              Just your mobile number. Your order earns points, and your
              favorites are one tap away.
            </p>
            <span
              className={`kiosk-phone-display${digits ? "" : " placeholder"}`}
              aria-label="Phone number"
            >
              {pretty}
            </span>
            <div className="kiosk-pad">
              {phoneKeys.map((k) => (
                <button
                  key={k.label}
                  type="button"
                  className={`kiosk-pad-btn dark${k.fn ? " fn" : ""}`}
                  onClick={k.act}
                  disabled={busy}
                  aria-label={k.fn ? k.label : `Digit ${k.label}`}
                >
                  {k.label}
                </button>
              ))}
            </div>
            {error && (
              <p className="kiosk-error" role="alert">
                {error}
              </p>
            )}
            <div className="kiosk-panel-actions">
              <button
                type="button"
                className="kiosk-panel-ghost"
                onClick={onClose}
                disabled={busy}
              >
                Continue as guest
              </button>
              <button
                type="button"
                className="kiosk-panel-primary"
                disabled={busy || digits.length !== 10}
                onClick={submitPhone}
              >
                {busy ? "Checking in…" : "Check in"}
              </button>
            </div>
          </>
        ) : (
          <>
            <h3 className="kiosk-panel-title">Your 4-digit code</h3>
            <p className="kiosk-panel-text">
              {pretty} has a code. Enter it to check in.
            </p>
            <div
              key={shakeKey}
              className={`kiosk-pin-dots in-panel${shakeKey > 0 ? " shake" : ""}`}
              aria-hidden="true"
            >
              {[0, 1, 2, 3].map((i) => (
                <span
                  key={i}
                  className={`kiosk-pin-dot${i < pin.length ? " filled" : ""}`}
                />
              ))}
            </div>
            {error && (
              <p className="kiosk-error" role="alert">
                {error}
              </p>
            )}
            <div className="kiosk-pad">
              {pinKeys.map((k) => (
                <button
                  key={k.label}
                  type="button"
                  className={`kiosk-pad-btn dark${k.fn ? " fn" : ""}`}
                  onClick={k.act}
                  disabled={busy}
                  aria-label={k.fn ? k.label : `Digit ${k.label}`}
                >
                  {k.label}
                </button>
              ))}
            </div>
            <div className="kiosk-panel-actions">
              <button
                type="button"
                className="kiosk-panel-ghost"
                onClick={onClose}
                disabled={busy}
              >
                Continue as guest
              </button>
              <button
                type="button"
                className="kiosk-panel-ghost"
                disabled={busy}
                onClick={() => {
                  setStep("phone");
                  setPin("");
                  setPendingToken(null);
                  setError(null);
                }}
              >
                Start over
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Set-PIN screen: the skippable offer shown right after a PIN-less
 * check-in ("create" mode) and the code changer opened from the
 * checked-in bag ("change" mode). Same 4-dot pad; the finished code
 * POSTs to /api/kiosk/set-pin with the full check-in token. Until
 * the owner runs the PIN migration, that route answers "not
 * available yet" — shown here as a plain sentence with an OK button;
 * the customer stays checked in either way.
 */
function SetPinScreen({
  token,
  mode,
  onDone,
}: {
  token: string;
  mode: "create" | "change";
  onDone: () => void;
}) {
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [shakeKey, setShakeKey] = useState(0);

  const submit = async (value: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await fetch("/api/kiosk/set-pin", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ pin: value }),
      });
      const d = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
      } | null;
      if (res.ok && d?.ok) {
        setSaved(true);
        setTimeout(onDone, 1100);
        return;
      }
      setShakeKey((k) => k + 1);
      setPin("");
      setMessage(
        d?.error || "Codes aren't available yet — you're checked in for today."
      );
    } catch {
      setShakeKey((k) => k + 1);
      setPin("");
      setMessage("Codes aren't available yet — you're checked in for today.");
    } finally {
      setBusy(false);
    }
  };

  const pressDigit = (d: string) => {
    if (busy || saved || pin.length >= 4) return;
    const next = pin + d;
    setPin(next);
    if (next.length === 4) void submit(next);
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
        if (!busy) setPin("");
      },
    },
    { label: "0", act: () => pressDigit("0") },
    {
      label: "⌫",
      fn: true,
      act: () => {
        if (!busy) setPin((p) => p.slice(0, -1));
      },
    },
  ];

  return (
    <div className="kiosk-panel-scrim" role="presentation">
      <div
        className="kiosk-panel"
        role="dialog"
        aria-modal="true"
        aria-label={
          mode === "create" ? "Create your 4-digit code" : "Change your code"
        }
      >
        <h3 className="kiosk-panel-title">
          {saved
            ? "✓ Code saved"
            : mode === "create"
              ? "Create your 4-digit code"
              : "Change your code"}
        </h3>
        <p className="kiosk-panel-text">
          {saved
            ? "Next visit: your number + this code. That's it."
            : mode === "create"
              ? "For next time: check in with your number + this code. Only you know it — pick 4 digits you'll remember."
              : "Choose a new 4-digit code. It replaces the old one right away."}
        </p>
        {!saved && (
          <>
            <div
              key={shakeKey}
              className={`kiosk-pin-dots in-panel${shakeKey > 0 ? " shake" : ""}`}
              aria-hidden="true"
            >
              {[0, 1, 2, 3].map((i) => (
                <span
                  key={i}
                  className={`kiosk-pin-dot${i < pin.length ? " filled" : ""}`}
                />
              ))}
            </div>
            <div className="kiosk-pad">
              {keys.map((k) => (
                <button
                  key={k.label}
                  type="button"
                  className={`kiosk-pad-btn dark${k.fn ? " fn" : ""}`}
                  onClick={k.act}
                  disabled={busy}
                  aria-label={k.fn ? k.label : `Digit ${k.label}`}
                >
                  {k.label}
                </button>
              ))}
            </div>
          </>
        )}
        {message && (
          <p className="kiosk-panel-notice" role="status">
            {message}
          </p>
        )}
        <div className="kiosk-panel-actions">
          <button
            type="button"
            className="kiosk-panel-ghost"
            onClick={onDone}
            disabled={busy}
          >
            {saved ? "Done" : message ? "OK" : mode === "create" ? "Skip" : "Cancel"}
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
