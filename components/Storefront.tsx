"use client";

// Madinah Market menu page: category sidebar + search, dish
// grid, per-dish options popup, cart (localStorage), pickup/delivery
// toggle, live delivery-fee quote, tip selector, live price breakdown
// and the two-step checkout. The server recomputes every total — the
// numbers here are only for display.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import Link from "next/link";
import { track } from "@vercel/analytics";

// CRO funnel events (Sami, 2026-12-31): menu_view → add_to_bag →
// checkout_start → order_paid, so we can see where customers stop.
// Counts/values only — never name, phone, address or email.
function funnel(event: string, data?: Record<string, string | number | boolean>) {
  try { track(event, data); } catch { /* analytics never blocks ordering */ }
}
function funnelPaid(orderId: number, totalCents: number, fulfillment: string) {
  try {
    const key = `mm_paid_tracked_${orderId}`;
    if (sessionStorage.getItem(key)) return;
    sessionStorage.setItem(key, "1");
  } catch { /* still send the event */ }
  funnel("order_paid", { total_cents: totalCents, fulfillment });
}
import { formatCents, type MenuItem, type SelectedOption } from "@/lib/menu";
import { displayDrinkLabel } from "@/lib/drinkLabel";
import { getBrowserClient } from "@/lib/supabase/client";
import {
  CART_EVENT,
  loadCart,
  saveCart,
  clearCart,
  lineKey,
  type CartLine,
} from "@/lib/cartClient";
import DishPopup from "./DishPopup";
import CompleteMeal from "./CompleteMeal";
import FreeSodaPromo from "./FreeSodaPromo";
import { freeSodaName, freeSodaState, promoEligibleSubtotalCents, WELCOME_SODA_MIN_CENTS, WELCOME_SODA_NAME } from "@/lib/promo";
import { normalizeCouponCode, validateWeekend5 } from "@/lib/coupon";
import { completeMealItems } from "@/lib/upsell";
import { formatMonthlyOrderNumber } from "@/lib/orderNumber";
import CurbsideHere from "./CurbsideHere";
import { checkoutOffersCurbside, type Fulfillment } from "@/lib/fulfillment";
import {
  computeServiceFeeCents,
  DEFAULT_FREE_DELIVERY,
  DEFAULT_SERVICE_FEE,
  freeDeliveryApplies,
  type FreeDeliveryConfig,
  type ServiceFeeConfig,
} from "@/lib/feePricing";
import {
  PICKUP_HOURS,
  DELIVERY_HOURS,
  DEFAULT_HOURS_CONFIG,
  pickupWindows,
  deliveryWindows,
  formatWindow,
  denverParts,
  denverDatePlusDays,
  denverTimeOnDateToISO,
  formatPickupWhenLabel,
  validatePickupTime,
  minutesToInputValue,
  type HoursConfig,
} from "@/lib/hours";

type FeeState =
  | { kind: "idle" }
  | { kind: "loading" }
  | {
      kind: "ok";
      quote_id: string;
      /** Pure DoorDash fee. */
      fee_cents: number;
      /** Restaurant's extra delivery markup, if any. */
      service_fee_cents: number;
      /** The ONE delivery amount the customer pays (fee + markup merged). */
      delivery_charge_cents: number;
      /** True when the Free Delivery promotion zeroed the charge. */
      free_delivery: boolean;
      label: string;
      expires_at: string;
    }
  | { kind: "far"; message: string }
  | { kind: "not_found" }
  | { kind: "error"; message: string }
  | { kind: "expired" };

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: string }>;
}

function taxFor(subtotal: number): number {
  return Math.round(subtotal * 0.08);
}

interface SiteState {
  settings: {
    ordering_enabled: boolean;
    pickup_enabled: boolean;
    delivery_enabled: boolean;
    /** Absent in older payloads = curbside ON (it ships enabled). */
    curbside_enabled?: boolean;
    /**
     * Active delivery provider (provider switch), riding inside the
     * public settings object. Absent in older payloads = DoorDash.
     */
    delivery_provider?: string;
    /** Flat delivery fee in cents when the provider is Shipday. */
    shipday_delivery_fee_cents?: number;
    /**
     * House Delivery update: the three provider switches. Absent in
     * older payloads — then the legacy delivery_provider decides.
     */
    delivery_doordash_enabled?: boolean;
    delivery_shipday_enabled?: boolean;
    delivery_house_enabled?: boolean;
  };
  unavailable: string[];
  promotions: { id: number; title: string; body: string; item_id: string | null }[];
  photos: Record<string, string>;
  hours?: HoursConfig;
}

interface DisplayLine {
  key: string;
  cartLine: CartLine;
  item: MenuItem;
  qty: number;
  unit_cents: number;
  line_total_cents: number;
}

export default function Storefront({
  testMode,
  menu,
  categories,
  fees,
}: {
  testMode: boolean;
  menu: MenuItem[];
  categories: string[];
  /** Service Fee / Free Delivery settings, read server-side (the
   * checkout server recomputes everything — display only). */
  fees?: { service_fee: ServiceFeeConfig; free_delivery: FreeDeliveryConfig };
}) {
  const [cart, setCart] = useState<CartLine[]>([]);
  const [cartLoaded, setCartLoaded] = useState(false);
  const [popupItem, setPopupItem] = useState<MenuItem | null>(null);
  const [activeCat, setActiveCat] = useState<string>("All");
  const [query, setQuery] = useState("");
  const [showCheckout, setShowCheckout] = useState(false);
  // Two-step checkout (after the sign-in/guest gate): 1 = details form,
  // 2 = review + the single "Place order — $total" button.
  const [checkoutStep, setCheckoutStep] = useState<0 | 1 | 2>(0);
  const [fulfillment, setFulfillment] = useState<Fulfillment>("pickup");
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [phone, setPhone] = useState("");
  // SMS opt-in (Twilio A2P): OPTIONAL and unticked by default — the
  // customer can always order without agreeing to texts. The choice is
  // sent with the order and saved on it as the consent record.
  const [smsConsent, setSmsConsent] = useState(false);
  const [address, setAddress] = useState("");
  const [car, setCar] = useState("");
  const [note, setNote] = useState("");
  const [giftCode, setGiftCode] = useState("");
  // Latest typed code, for the Apply race guard below: the async
  // handler's closure only sees the code from its render, so
  // comparing against state there could attach one card's balance
  // to a different code typed while the check was in flight.
  const giftCodeRef = useRef("");
  const [giftBalance, setGiftBalance] = useState<number | null>(null);
  const [giftMsg, setGiftMsg] = useState("");
  // Coupon WEEKEND5 (Sami, 2027-01-01): pickup $100+ eligible food,
  // 5% off, expires Sun Jan 3 6:45 PM Denver. Preview only here —
  // the server re-validates code/expiry/phone at checkout.
  const [couponCode, setCouponCode] = useState("");
  const [couponApplied, setCouponApplied] = useState(false);
  const [couponMsg, setCouponMsg] = useState("");
  const [fee, setFee] = useState<FeeState>({ kind: "idle" });
  const [quoteNonce, setQuoteNonce] = useState(0);
  const [tipPercent, setTipPercent] = useState(10);
  const [tipCustom, setTipCustom] = useState("");
  const [error, setError] = useState("");
  const [placing, setPlacing] = useState(false);
  // Synchronous double-tap guard: `placing` state may not have
  // re-rendered between two fast taps, and a second POST creates a
  // second order (gift-full orders would both mark paid).
  const placingRef = useRef(false);
  const [successOrder, setSuccessOrder] = useState<number | null>(null);
  // Monthly display number (#01 restarting each month) for the
  // success banner — resolved after payment via /api/track-order;
  // null until then (banner falls back to the internal id).
  const [successMonthly, setSuccessMonthly] = useState<{
    monthly_key?: string | null;
    monthly_number?: number | null;
  } | null>(null);
  // The just-placed order's fulfillment + phone (kept in sessionStorage
  // across the Stripe redirect) — drives the curbside "I'm here" button
  // on the confirmation banner.
  const [lastOrder, setLastOrder] = useState<{
    id: number;
    fulfillment: Fulfillment;
    phone: string;
    car: string;
    /** Scheduled pickup ISO ("" for ASAP) — the banner's ⏰ line. */
    scheduled_for: string;
    /** Client-side total at placement + whether the order was a guest
     *  order — drives the banner's earned/missed points line. */
    total_cents?: number;
    guest?: boolean;
  } | null>(null);
  // Resolve the success banner's monthly order number. The Stripe
  // webhook assigns it at payment, which can land a moment after the
  // redirect back — retry a few times, then keep the id fallback.
  useEffect(() => {
    if (successOrder === null || !lastOrder?.phone || lastOrder.id !== successOrder) {
      return;
    }
    let cancelled = false;
    let tries = 0;
    const attempt = async () => {
      tries += 1;
      try {
        const res = await fetch("/api/track-order", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ order_id: successOrder, phone: lastOrder.phone }),
        });
        const data = (await res.json().catch(() => null)) as {
          found?: boolean;
          order?: {
            monthly_key?: string | null;
            monthly_number?: number | null;
          };
        } | null;
        if (cancelled) return;
        if (data?.found && data.order?.monthly_number) {
          setSuccessMonthly({
            monthly_key: data.order.monthly_key ?? null,
            monthly_number: data.order.monthly_number,
          });
          return;
        }
      } catch {
        /* retry below */
      }
      if (!cancelled && tries < 5) {
        setTimeout(attempt, 2000);
      }
    };
    void attempt();
    return () => {
      cancelled = true;
    };
  }, [successOrder, lastOrder]);

  const [qrSource, setQrSource] = useState(false);
  const [installEvent, setInstallEvent] = useState<BeforeInstallPromptEvent | null>(null);
  const [accountName, setAccountName] = useState<string | null>(null);
  const [accountEmail, setAccountEmail] = useState<string | null>(null);
  const [guestChosen, setGuestChosen] = useState(false);
  const [siOpen, setSiOpen] = useState(false);
  const [siEmail, setSiEmail] = useState("");
  const [siPassword, setSiPassword] = useState("");
  const [siBusy, setSiBusy] = useState(false);
  const [siError, setSiError] = useState("");
  // Loyalty (signed-in customers only).
  const [pointsBalance, setPointsBalance] = useState<number | null>(null);
  // Welcome soda preview (server-checked via /api/account/me):
  // true only for a signed-in account with no prior paid order.
  const [welcomeEligible, setWelcomeEligible] = useState<boolean | null>(null);
  const [usePoints, setUsePoints] = useState(false);
  // The $100-a-month unlock gate (rules: lib/points.ts). Null until
  // /api/account/me answers; the server re-checks at checkout anyway.
  const [pointsGate, setPointsGate] = useState<{
    unlocked: boolean;
    monthSpentCents: number;
    remainingToUnlockCents: number;
  } | null>(null);
  // Admin-controlled site state (switches, sold-out dishes, promotions,
  // uploaded photos). Defaults keep the site fully open until loaded.
  const [siteState, setSiteState] = useState<SiteState | null>(null);
  // Scheduled pickup: ASAP, or a chosen time today / tomorrow.
  const [pickupWhen, setPickupWhen] = useState<"asap" | "later">("asap");
  const [pickupDay, setPickupDay] = useState<"today" | "tomorrow">("today");
  const [pickupTime, setPickupTime] = useState("");
  const feeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const feeSeq = useRef(0);

  // Load cart + URL state once on mount.
  useEffect(() => {
    funnel("menu_view", { menu_items: menu.length });
    setCart(loadCart());
    setCartLoaded(true);
    const params = new URLSearchParams(window.location.search);
    if (params.get("source") === "qr") setQrSource(true);
    const orderParam = Number(params.get("order"));
    if (orderParam && params.get("paid") === "1") {
      // Verify payment server-side before banner/cart-clear: URL
      // params alone must never fake a paid order (Dec 26 audit).
      // Returning from Stripe: recover the just-placed order's details
      // (saved by placeOrder before the redirect) for the curbside
      // "I'm here" button on the confirmation banner.
      try {
        const raw = sessionStorage.getItem("mm_last_order");
        if (raw) {
          const saved = JSON.parse(raw) as {
            id?: number;
            fulfillment?: Fulfillment;
            phone?: string;
            car?: string;
            scheduled_for?: string;
            total_cents?: number;
            guest?: boolean;
          };
          if (saved.id === orderParam && saved.fulfillment && saved.phone) {
            fetch("/api/track-order", { method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ order_id: orderParam, phone: saved.phone }) })
              .then((r) => r.json()).then((x) => {
                if (x?.found && (x.order?.payment_status === "paid" || x.order?.payment_status === "test_paid")) {
                  funnelPaid(orderParam, saved.total_cents ?? 0, saved.fulfillment ?? "pickup");
                  setSuccessOrder(orderParam); setCart([]); clearCart();
                }
              }).catch(() => {});
            setLastOrder({
              id: orderParam,
              fulfillment: saved.fulfillment,
              phone: saved.phone,
              car: saved.car ?? "",
              scheduled_for: saved.scheduled_for ?? "",
              total_cents: saved.total_cents,
              guest: saved.guest,
            });
          }
        }
      } catch {
        /* the banner simply shows without the button */
      }
    }
    const onInstall = (e: Event) => {
      e.preventDefault();
      setInstallEvent(e as BeforeInstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", onInstall);
    return () => window.removeEventListener("beforeinstallprompt", onInstall);
  }, []);

  useEffect(() => {
    if (cartLoaded) saveCart(cart);
  }, [cart, cartLoaded]);

  // A fresh checkout always starts on step 1 (details) — never on the
  // review step of a previous, closed checkout.
  useEffect(() => {
    if (!showCheckout) setCheckoutStep(0);
    else funnel("checkout_start", { subtotal_cents: subtotal, item_count: itemCount, fulfillment });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showCheckout]);

  // The checkout screens scroll inside their own middle area (the bar
  // is built into the screen) — every screen change starts at the top.
  const checkoutScrollRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    checkoutScrollRef.current?.scrollTo({ top: 0 });
  }, [checkoutStep, showCheckout]);

  // The checkout sheet is a fixed screen that must start exactly
  // where the header ends and fill the rest of the window. Measure
  // both in real pixels (no guessed offsets): park the header at the
  // top, read its bottom edge, size the sheet to the window, and lock
  // the page behind it. Closing restores the page as it was.
  const [sheetBox, setSheetBox] = useState<{
    top: number;
    height: number;
  } | null>(null);
  useEffect(() => {
    if (!showCheckout) return;
    const header = document.querySelector<HTMLElement>(".site-header");
    const measure = () => {
      const bottom = header
        ? Math.round(header.getBoundingClientRect().bottom)
        : 88;
      setSheetBox({
        top: bottom,
        height: Math.max(240, window.innerHeight - bottom),
      });
    };
    const prevScroll = window.scrollY;
    const prevOverflow = document.body.style.overflow;
    window.scrollTo(0, document.documentElement.scrollHeight);
    measure();
    document.body.style.overflow = "hidden";
    window.addEventListener("resize", measure);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("resize", measure);
      window.scrollTo(0, prevScroll);
    };
  }, [showCheckout]);

  // The header bag button (TopNav) asks us to open the checkout panel —
  // the same thing the bottom bar's "Checkout →" does.
  const openCheckoutRef = useRef<() => void>(() => {});
  useEffect(() => {
    openCheckoutRef.current = () => {
      if (lines.length === 0) return;
      setShowCheckout(true);
      setTimeout(
        () =>
          document
            .getElementById("checkout")
            ?.scrollIntoView({ behavior: "smooth" }),
        50
      );
    };
  });
  useEffect(() => {
    const handler = () => openCheckoutRef.current();
    window.addEventListener("mm:open-checkout", handler);
    return () => window.removeEventListener("mm:open-checkout", handler);
  }, []);

  // Admin-controlled site state: switches, sold-out dishes, promotions,
  // uploaded dish photos. Loaded once; the site fails open (all ordering
  // on, everything available) if it cannot be reached.
  useEffect(() => {
    fetch("/api/admin")
      .then((r) => (r.ok ? r.json() : null))
      .then((data: SiteState | null) => {
        if (data) setSiteState(data);
      })
      .catch(() => {});
  }, []);

  const orderingClosed = siteState !== null && !siteState.settings.ordering_enabled;
  const pickupOff = siteState !== null && !siteState.settings.pickup_enabled;
  const deliveryOff = siteState !== null && !siteState.settings.delivery_enabled;
  const curbsideOff =
    siteState !== null && !checkoutOffersCurbside(siteState.settings);
  const unavailableSet = new Set(siteState?.unavailable ?? []);
  const promos = siteState?.promotions ?? [];
  const dishPhotos = siteState?.photos ?? {};
  // Admin-editable hours (fall back to the built-in defaults until the
  // site state loads or if the server does not send them).
  const hoursCfg = siteState?.hours ?? DEFAULT_HOURS_CONFIG;
  const pickupWins = siteState?.hours ? pickupWindows(hoursCfg) : PICKUP_HOURS;
  // The pickup window of the scheduled-pickup day choice (today's or
  // tomorrow's weekday window — e.g. Sunday's shorter hours tomorrow).
  const pickupDayWin =
    pickupWins[denverDatePlusDays(new Date(), pickupDay === "tomorrow" ? 1 : 0).dayIndex];

  // The scheduled-pickup ISO for the current day/time choice: the
  // picked Denver wall time on today's or tomorrow's Denver date.
  function buildScheduledIso(): string | null {
    if (!pickupTime) return null;
    const ymd = denverDatePlusDays(new Date(), pickupDay === "tomorrow" ? 1 : 0).ymd;
    return denverTimeOnDateToISO(pickupTime, ymd);
  }
  const deliveryWins = siteState?.hours ? deliveryWindows(hoursCfg) : DELIVERY_HOURS;

  // If the admin turned the selected fulfillment type off, switch over.
  useEffect(() => {
    if (fulfillment === "pickup" && pickupOff && !deliveryOff) setFulfillment("delivery");
    if (fulfillment === "delivery" && deliveryOff && !pickupOff) setFulfillment("pickup");
    if (fulfillment === "curbside" && curbsideOff) {
      setFulfillment(!pickupOff ? "pickup" : "delivery");
    }
  }, [fulfillment, pickupOff, deliveryOff, curbsideOff]);

  // Load the signed-in customer's profile: greet them and prefill the
  // checkout form from their saved details (only into fields still empty).
  async function loadAccountFromToken(token: string) {
    try {
      const res = await fetch("/api/account/me", {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return;
      const me = await res.json();
      const p = me.profile ?? {};
      setAccountName(p.display_name || me.email || "My account");
      setAccountEmail(me.email ?? null);
      if (p.display_name) {
        const parts = p.display_name.trim().split(/\s+/);
        setFirstName((prev) => prev || parts[0] || "");
        if (parts.length > 1)
          setLastName((prev) => prev || parts.slice(1).join(" "));
      }
      if (p.phone) setPhone((prev) => prev || p.phone);
      if (p.default_address) setAddress((prev) => prev || p.default_address);
      setWelcomeEligible(me.welcome_soda_eligible === true);
      // Loyalty balance for the checkout points box (rides along with /me).
      if (me.points && typeof me.points.balance === "number") {
        setPointsBalance(me.points.balance);
        if (typeof me.points.unlocked === "boolean") {
          setPointsGate({
            unlocked: me.points.unlocked,
            monthSpentCents: me.points.monthSpentCents ?? 0,
            remainingToUnlockCents: me.points.remainingToUnlockCents ?? 0,
          });
        }
      }
    } catch {
      /* guest checkout is unaffected */
    }
  }

  useEffect(() => {
    const client = getBrowserClient();
    if (!client) return;
    client.auth
      .getSession()
      .then(async ({ data }) => {
        const token = data.session?.access_token;
        if (token) await loadAccountFromToken(token);
        // Returning from Google sign-in: re-open the checkout panel.
        try {
          if (token && sessionStorage.getItem("mm_open_checkout") === "1") {
            sessionStorage.removeItem("mm_open_checkout");
            setShowCheckout(true);
            setTimeout(
              () => document.getElementById("checkout")?.scrollIntoView({ behavior: "smooth" }),
              80
            );
          }
        } catch {
          /* ignore */
        }
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // PWA install counting (owner stat on Admin → Overview): count each
  // device once — when the browser fires `appinstalled` (Android /
  // Chrome), or the first time the site is opened as an installed app
  // (standalone display mode — also the only signal iOS gives). The
  // localStorage flag is set BEFORE the report so a failed send never
  // double-counts later; counting must never disturb shopping.
  useEffect(() => {
    try {
      if (localStorage.getItem("mm_install_counted") === "1") return;
      const report = (kind: "installed" | "standalone") => {
        try {
          localStorage.setItem("mm_install_counted", "1");
        } catch {
          /* private mode — the report still goes out once per session */
        }
        fetch("/api/app-install", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind }),
          keepalive: true,
        }).catch(() => {});
      };
      const standalone =
        window.matchMedia("(display-mode: standalone)").matches ||
        (window.navigator as unknown as { standalone?: boolean }).standalone === true;
      if (standalone) {
        report("standalone");
        return;
      }
      const onInstalled = () => report("installed");
      window.addEventListener("appinstalled", onInstalled);
      return () => window.removeEventListener("appinstalled", onInstalled);
    } catch {
      /* counting is optional — shopping is not */
    }
  }, []);

  // Sign in without leaving checkout (the "Sign in or continue as guest"
  // choice at the top of the checkout panel).
  async function inlineSignIn() {
    setSiError("");
    setSiBusy(true);
    try {
      const client = getBrowserClient();
      if (!client) throw new Error("Sign-in is not available right now.");
      const { data, error } = await client.auth.signInWithPassword({
        email: siEmail.trim(),
        password: siPassword,
      });
      if (error) throw new Error(error.message);
      const token = data.session?.access_token;
      if (token) await loadAccountFromToken(token);
      setSiOpen(false);
      setSiPassword("");
    } catch (e) {
      setSiError(e instanceof Error ? e.message : "Sign-in failed. Please try again.");
    } finally {
      setSiBusy(false);
    }
  }

  // Google sign-in leaves the site and comes back; remember to re-open
  // the checkout panel on return (the cart itself survives in localStorage).
  async function googleSignIn() {
    setSiError("");
    try {
      const client = getBrowserClient();
      if (!client) throw new Error("unavailable");
      try {
        sessionStorage.setItem("mm_open_checkout", "1");
      } catch {
        /* ignore */
      }
      const { error } = await client.auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo: `${window.location.origin}/menu` },
      });
      if (error) throw new Error(error.message);
    } catch {
      setSiError(
        "Google sign-in is not switched on yet — please use email sign-in or continue as guest."
      );
    }
  }

  async function inlineSignOut() {
    const client = getBrowserClient();
    if (client) await client.auth.signOut().catch(() => {});
    setAccountName(null);
    setAccountEmail(null);
    setGuestChosen(false);
    setPointsBalance(null);
    setUsePoints(false);
  }

  const menuById = useMemo(
    () => Object.fromEntries(menu.map((m) => [m.id, m])),
    [menu]
  );

  const lines: DisplayLine[] = useMemo(() => {
    const out: DisplayLine[] = [];
    for (const cl of cart) {
      const item = menuById[cl.id];
      if (!item) continue;
      const unit =
        item.price_cents +
        cl.options.reduce((s, o) => s + (o.price_delta_cents || 0), 0);
      out.push({
        key: lineKey(cl),
        cartLine: cl,
        item,
        qty: cl.qty,
        unit_cents: unit,
        line_total_cents: unit * cl.qty,
      });
    }
    return out;
  }, [cart, menuById]);

  const itemCount = lines.reduce((s, l) => s + l.qty, 0);
  const subtotal = lines.reduce((s, l) => s + l.line_total_cents, 0);
  // Loyalty preview: whole 50-point blocks ($2.00 each), capped by the
  // subtotal. The server recomputes this authoritatively at checkout.
  const redeemBlocks =
    usePoints && pointsBalance !== null && pointsGate?.unlocked
      ? Math.min(Math.floor(pointsBalance / 50), Math.floor(subtotal / 200))
      : 0;
  const loyaltyPreview = redeemBlocks * 200;
  const couponEligible = promoEligibleSubtotalCents(
    lines.map((l) => ({ id: l.item.id, line_total_cents: l.line_total_cents }))
  );
  const couponCheck = couponApplied
    ? validateWeekend5({
        code: normalizeCouponCode(couponCode),
        fulfillment,
        eligible_subtotal_cents: couponEligible,
      })
    : null;
  const couponPreview = couponCheck?.ok ? couponCheck.discount_cents : 0;
  const discountPreview = loyaltyPreview + couponPreview;
  const tax = taxFor(subtotal - discountPreview);
  const tipCustomCents = tipCustom ? Math.round(Number(tipCustom) * 100) : NaN;
  const tip =
    tipCustom && Number.isFinite(tipCustomCents)
      ? Math.min(Math.max(tipCustomCents, 0), 20000)
      : Math.round((subtotal * Math.min(Math.max(tipPercent, 0), 30)) / 100);
  // Service Fee preview — same pure function the server uses, on the
  // food subtotal (before the loyalty discount, exactly like checkout).
  const serviceFeePreview = computeServiceFeeCents(
    subtotal,
    fees?.service_fee ?? DEFAULT_SERVICE_FEE
  );
  // Delivery providers: EVERY delivery now resolves through the
  // quote endpoint (House → DoorDash → Shipday, with radius
  // fall-through) and checkout verifies the stored quote. The old
  // Shipday-only flat-fee NO-quote path was retired 2026-12-02 when
  // Shipday became distance-priced at the DoorDash rate (Sami's
  // decision), so `shipdayMode` is permanently false and every
  // branch below takes the quote path for every provider.
  const dlSettings = siteState?.settings;
  const enablesKnown =
    !!dlSettings &&
    (dlSettings.delivery_house_enabled !== undefined ||
      dlSettings.delivery_doordash_enabled !== undefined ||
      dlSettings.delivery_shipday_enabled !== undefined);
  void enablesKnown;
  const shipdayMode = false;
  const shipdayFeeCents = Math.max(
    0,
    Math.round(siteState?.settings.shipday_delivery_fee_cents ?? 699)
  );
  const shipdayFreeDelivery =
    shipdayMode &&
    freeDeliveryApplies(subtotal, fees?.free_delivery ?? DEFAULT_FREE_DELIVERY);
  // Free-delivery hint (owner-approved 2026-12-02): when the promotion is
  // on and the food subtotal is within $25 of the threshold, the checkout
  // fee line tells the customer how much more food makes delivery free.
  // The amounts come from the live admin setting, never hardcoded.
  const fdCfg = fees?.free_delivery ?? DEFAULT_FREE_DELIVERY;
  const fdRemainingCents = Math.round(fdCfg.threshold_cents ?? 0) - subtotal;
  const fdHintCents =
    fdCfg.enabled && fdRemainingCents > 0 && fdRemainingCents <= 2500
      ? fdRemainingCents
      : 0;
  const deliveryFee =
    fulfillment !== "delivery"
      ? 0
      : shipdayMode
        ? shipdayFreeDelivery
          ? 0
          : shipdayFeeCents
        : fee.kind === "ok"
          ? fee.delivery_charge_cents
          : 0;
  const total = subtotal - discountPreview + serviceFeePreview + tax + deliveryFee + tip;
  // Mobile cart bar estimate (Sami CRO fix, 2026-12-31): same math as
  // the bag breakdown — subtotal − discount + service fee + 8% tax +
  // delivery — but WITHOUT tip, which is chosen at checkout.
  const estTotalNoTip = total - tip;
  const giftPreview = giftBalance !== null ? (giftBalance >= total ? total : Math.max(0, Math.min(giftBalance, total - 50))) : 0;
  const duePreview = total - giftPreview;
  // Loyalty earn preview — the same rule the server awards by
  // (lib/points.ts: floor(total_cents / 200), i.e. 1 point per $2).
  // Display only; the server recomputes from the final order total.
  const earnPreview = Math.max(0, Math.floor(total / 200));
  // Slim rewards reminder shown at the top of the bag (panel + checkout
  // bag step). Guests get a sign-in button that lands on the checkout
  // sign-in box; members get the positive "you're earning" line.
  const pointsNudgeJsx =
    earnPreview > 0 ? (
      accountEmail ? (
        <div className="points-nudge ok">
          ⭐ You&rsquo;re earning {earnPreview} point{earnPreview === 1 ? "" : "s"} on this
          order ✓
        </div>
      ) : (
        <button
          type="button"
          className="points-nudge"
          onClick={() => {
            setCheckoutStep(1);
            setShowCheckout(true);
          }}
        >
          ⭐ Sign in to earn {earnPreview} point{earnPreview === 1 ? "" : "s"} on this
          order →
        </button>
      )
    ) : null;

  // The header bag pill shows "count · subtotal" like the reference
  // site — TopNav has no menu prices, so the subtotal is shared with
  // it through localStorage whenever it changes.
  useEffect(() => {
    try {
      localStorage.setItem("mm_cart_subtotal_cents", String(subtotal));
    } catch {
      /* private mode — the pill simply shows the count alone */
    }
    window.dispatchEvent(new Event(CART_EVENT));
  }, [subtotal]);

  // Add (or merge) a cart line: same dish + same options + same
  // instructions merges; anything different stays a separate line.
  const addLine = useCallback(
    (item: MenuItem, qty: number, options: SelectedOption[], instructions: string) => {
      funnel("add_to_bag", { item_id: item.id, qty });
      const incoming: CartLine = { id: item.id, qty, options, instructions };
      const key = lineKey(incoming);
      setCart((prev) => {
        const idx = prev.findIndex((l) => lineKey(l) === key);
        if (idx === -1) return [...prev, incoming];
        const next = [...prev];
        next[idx] = { ...next[idx], qty: Math.min(next[idx].qty + qty, 50) };
        return next;
      });
    },
    []
  );

  // "Complete your meal" upsell row (Sami, 2026-12-24) — shown in
  // the desktop bag panel and the bag step; one tap adds, ignoring
  // it is no extra step. Items/prices from the live menu.
  // Free-soda promo banner — pickup every $50 = 2 free
  // ($100 = 4…), delivery every $100 = 3 free ($200 = 6…). Sits right above Complete your meal so the
  // one-tap drink/side suggestions help reach the threshold.
  // Never promise free soda the kitchen marked sold out (server
  // enforces the same rule at checkout).
  const canSodaAvailable =
    menu.some((m) => m.id === "can-soda") && !unavailableSet.has("can-soda");
  const promoSubtotal = couponEligible;
  const freeSodaEarned =
    canSodaAvailable && freeSodaState(promoSubtotal, fulfillment) === "earned";
  const welcomeEarned =
    canSodaAvailable && welcomeEligible === true && subtotal >= WELCOME_SODA_MIN_CENTS;
  const freeSodaJsx = canSodaAvailable ? (
    <FreeSodaPromo
      subtotalCents={promoSubtotal}
      welcomeSubtotalCents={subtotal}
      fulfillment={fulfillment}
      welcomeEligible={welcomeEligible}
      welcomeGuest={!accountEmail}
      onWelcomeGuest={() => {
        setCheckoutStep(1);
        setShowCheckout(true);
      }}
    />
  ) : null;
  const completeMealJsx = (
    <CompleteMeal
      items={completeMealItems(menu, cart, unavailableSet, freeSodaEarned || welcomeEarned)}
      photoOf={(item) => dishPhotos[item.id] ?? item.image}
      onAdd={(item) => addLine(item, 1, [], "")}
    />
  );

  // Quantity of the plain (no options, no instructions) line of a dish —
  // used by the simple Add/stepper controls on dishes without options.
  const plainQty = useCallback(
    (itemId: string) =>
      cart.find((l) => l.id === itemId && l.options.length === 0 && !l.instructions)
        ?.qty ?? 0,
    [cart]
  );

  const setPlainQty = useCallback((item: MenuItem, qty: number) => {
    if (qty > plainQty(item.id)) funnel("add_to_bag", { item_id: item.id, qty: qty - plainQty(item.id) });
    setCart((prev) => {
      const idx = prev.findIndex(
        (l) => l.id === item.id && l.options.length === 0 && !l.instructions
      );
      if (qty <= 0) {
        return idx === -1 ? prev : prev.filter((_, i) => i !== idx);
      }
      if (idx === -1) {
        return [...prev, { id: item.id, qty: Math.min(qty, 50), options: [], instructions: "" }];
      }
      const next = [...prev];
      next[idx] = { ...next[idx], qty: Math.min(qty, 50) };
      return next;
    });
  }, [plainQty]);

  const setLineQty = useCallback((key: string, qty: number) => {
    setCart((prev) =>
      qty <= 0
        ? prev.filter((l) => lineKey(l) !== key)
        : prev.map((l) => (lineKey(l) === key ? { ...l, qty: Math.min(qty, 50) } : l))
    );
  }, []);

  const totalQtyFor = useCallback(
    (itemId: string) =>
      cart.filter((l) => l.id === itemId).reduce((s, l) => s + l.qty, 0),
    [cart]
  );

  // Fly-to-bag animation (Sami's pick — option B): a clone of the dish
  // photo flies from the card / options popup to the floating bag bar,
  // which then pulses once. Purely visual and fully guarded — the cart
  // state updates exactly as before, and any failure here is ignored.
  const flyToBag = useCallback(
    (sourceImg: HTMLImageElement | null, src: string) => {
      try {
        if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
          return;
        const start = sourceImg?.getBoundingClientRect();
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const sx = start ? start.left + start.width / 2 : vw / 2;
        const sy = start ? start.top + start.height / 2 : vh / 2;
        const size = start ? Math.max(48, Math.min(start.width, 200)) : 120;
        // The bag bar exists only once the cart is non-empty, so wait
        // two frames for it to render before measuring it. If it is
        // still missing, aim at where it sits (bottom centre).
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            try {
              const bar = document.querySelector<HTMLElement>(".cart-bar");
              const rect = bar?.getBoundingClientRect();
              const ex = rect ? rect.left + rect.width / 2 : vw / 2;
              const ey = rect ? rect.top + rect.height / 2 : vh - 44;
              const clone = document.createElement("img");
              clone.src = src;
              clone.alt = "";
              clone.setAttribute("aria-hidden", "true");
              Object.assign(clone.style, {
                position: "fixed",
                left: `${sx - size / 2}px`,
                top: `${sy - size / 2}px`,
                width: `${size}px`,
                height: `${size}px`,
                objectFit: "cover",
                borderRadius: "18px",
                zIndex: "999",
                pointerEvents: "none",
                margin: "0",
                boxShadow: "0 12px 32px rgba(0,0,0,0.35)",
              });
              document.body.appendChild(clone);
              const dx = ex - sx;
              const dy = ey - sy;
              const anim = clone.animate(
                [
                  { transform: "translate(0px, 0px) scale(1)", opacity: "1" },
                  {
                    transform: `translate(${dx * 0.72}px, ${
                      dy * 0.72 - 56
                    }px) scale(0.32)`,
                    opacity: "0.9",
                    offset: 0.72,
                  },
                  {
                    transform: `translate(${dx}px, ${dy}px) scale(0.05)`,
                    opacity: "0.2",
                  },
                ],
                { duration: 650, easing: "cubic-bezier(.45,.02,.35,1)" }
              );
              anim.onfinish = () => {
                clone.remove();
                try {
                  bar?.animate(
                    [
                      { transform: "translateX(-50%) scale(1)" },
                      { transform: "translateX(-50%) scale(1.07)", offset: 0.4 },
                      { transform: "translateX(-50%) scale(1)" },
                    ],
                    { duration: 320, easing: "ease-out" }
                  );
                } catch {
                  /* the pulse is decorative only */
                }
              };
              anim.oncancel = () => clone.remove();
              setTimeout(() => clone.remove(), 1600);
            } catch {
              /* the animation must never break adding to the cart */
            }
          });
        });
      } catch {
        /* the animation must never break adding to the cart */
      }
    },
    []
  );

  // Dish-card "+ Add" / stepper "+": update the cart exactly as before
  // and fly the card's photo to the bag bar.
  const handleQuickAdd = (
    e: ReactMouseEvent<HTMLElement>,
    item: MenuItem,
    qty: number
  ) => {
    const card = (e.currentTarget as HTMLElement).closest("article");
    const img = card?.querySelector("img") as HTMLImageElement | null;
    setPlainQty(item, qty);
    flyToBag(img, dishPhotos[item.id] ?? item.image);
  };

  // Debounced DoorDash delivery quote while the address is typed
  // (Stage 3: /api/delivery-quote stores the quote server-side; the
  // quote id goes to checkout, which re-loads the fee from the store —
  // the browser's numbers are never trusted). The tip is an input
  // because tipping the driver lowers the DoorDash fee.
  // Shipday mode never quotes: the fee is the flat admin-set amount.
  useEffect(() => {
    if (fulfillment !== "delivery") return;
    if (shipdayMode) return;
    if (feeTimer.current) clearTimeout(feeTimer.current);
    const trimmed = address.trim();
    if (trimmed.length < 6) {
      setFee({ kind: "idle" });
      return;
    }
    setFee({ kind: "loading" });
    const seq = ++feeSeq.current;
    feeTimer.current = setTimeout(async () => {
      try {
        const res = await fetch("/api/delivery-quote", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            address: trimmed,
            phone: phone.trim() || undefined,
            tip_cents: tip,
            subtotal_cents: subtotal,
          }),
        });
        const data = await res.json();
        if (seq !== feeSeq.current) return; // a newer quote is in flight
        if (data.error === "far") {
          setFee({ kind: "far", message: String(data.message ?? "That address is outside our delivery area.") });
        } else if (data.error === "not_found") {
          setFee({ kind: "not_found" });
        } else if (data.error) {
          setFee({
            kind: "error",
            message: String(data.message ?? "We could not get a delivery quote right now."),
          });
        } else {
          const eta =
            data.provider === "house"
              ? "🏠 Delivered by our own driver"
              : data.estimated_dropoff_at
                ? `Arrives about ${new Date(data.estimated_dropoff_at).toLocaleTimeString([], {
                    hour: "numeric",
                    minute: "2-digit",
                  })}`
                : "";
          setFee({
            kind: "ok",
            quote_id: String(data.quote_id),
            fee_cents: Number(data.fee_cents) || 0,
            service_fee_cents: Number(data.service_fee_cents) || 0,
            // Nullish/finite, not ||: a free-delivery quote legitimately
            // has delivery_charge_cents 0 while fee_cents > 0 — the old
            // || fallback resurrected the full fee in the preview.
            delivery_charge_cents:
              data.delivery_charge_cents != null &&
              Number.isFinite(Number(data.delivery_charge_cents))
                ? Number(data.delivery_charge_cents)
                : (Number(data.fee_cents) || 0) +
                  (Number(data.service_fee_cents) || 0),
            free_delivery: data.free_delivery === true,
            label: eta,
            expires_at: String(data.expires_at),
          });
        }
      } catch {
        if (seq === feeSeq.current) {
          setFee({
            kind: "error",
            message: "We could not get a delivery quote right now. Please try again.",
          });
        }
      }
    }, 700);
    return () => {
      if (feeTimer.current) clearTimeout(feeTimer.current);
    };
  }, [address, fulfillment, phone, tip, quoteNonce, subtotal, shipdayMode]); // eslint-disable-line react-hooks/exhaustive-deps

  // Quote expiry: when the stored quote lapses, refresh it and show
  // the (possibly changed) fee before the customer pays — a changed
  // total is never charged silently.
  useEffect(() => {
    if (fee.kind !== "ok") return;
    const ms = new Date(fee.expires_at).getTime() - Date.now();
    const fire = () => {
      setFee({ kind: "expired" });
      setQuoteNonce((n) => n + 1);
    };
    if (ms <= 0) {
      fire();
      return;
    }
    const t = setTimeout(fire, ms);
    return () => clearTimeout(t);
  }, [fee]);

  // DoorDash mode blocks checkout until a live quote exists; Shipday
  // mode only needs the address itself (the fee is flat).
  const checkoutBlocked =
    fulfillment === "delivery" &&
    (shipdayMode ? address.trim().length < 6 : fee.kind !== "ok");

  // Guest form first (Sami CRO fix, 2026-12-31): the details form shows
  // immediately; sign-in is an optional banner above it (points /
  // welcome soda), never a gate. Signed-in flow unchanged, prefilled.
  const formOpen = true;
  void guestChosen;
  const fullName = `${firstName} ${lastName}`.trim();

  // Step 1 → Step 2 (Review): the same client-side checks placeOrder
  // runs before submitting (the server still validates everything
  // again at placement). All form input stays untouched, so "← Back"
  // from the review step returns to a fully preserved form.
  function goToReview() {
    setError("");
    if (lines.length === 0) return setError("Your cart is empty.");
    if (fullName.length < 2) return setError("Please enter your name.");
    if (phone.replace(/\D/g, "").length < 7)
      return setError("Please enter your phone number.");
    if (fulfillment === "delivery" && shipdayMode && address.trim().length < 6) {
      return setError("Please enter the delivery address.");
    }
    if (fulfillment === "delivery" && !shipdayMode && fee.kind !== "ok") {
      return setError(
        "Please enter a delivery address inside our delivery area first."
      );
    }
    if (fulfillment === "curbside" && car.trim().length < 3) {
      return setError("Please tell us your car (color & type) so we can find you outside.");
    }
    if (fulfillment === "pickup" && pickupWhen === "later") {
      const iso = buildScheduledIso();
      if (!iso) return setError("Please choose a pickup time.");
      const problem = validatePickupTime(iso, new Date(), hoursCfg);
      if (problem) return setError(problem);
    }
    // A typed-but-not-applied gift code would otherwise be sent to
    // checkout unseen in the review total (or fail there if invalid).
    if (giftCode.trim() && giftBalance === null) {
      return setError("Tap Apply next to your gift card code first, or clear the code.");
    }
    if (couponCode.trim() && !couponApplied) {
      return setError("Tap Apply next to your coupon code first, or clear the code.");
    }
    if (couponApplied && couponCheck && !couponCheck.ok) {
      return setError(couponCheck.error);
    }
    setCheckoutStep(2);
    setTimeout(
      () =>
        document
          .getElementById("checkout")
          ?.scrollIntoView({ behavior: "smooth" }),
      50
    );
  }

  async function placeOrder() {
    setError("");
    if (lines.length === 0) return setError("Your cart is empty.");
    if (fullName.length < 2) return setError("Please enter your name.");
    if (phone.replace(/\D/g, "").length < 7) return setError("Please enter your phone number.");
    if (fulfillment === "delivery" && shipdayMode && address.trim().length < 6) {
      return setError("Please enter the delivery address.");
    }
    if (fulfillment === "delivery" && !shipdayMode && fee.kind !== "ok") {
      return setError("Please enter a delivery address inside our delivery area first.");
    }
    if (fulfillment === "curbside" && car.trim().length < 3) {
      return setError("Please tell us your car (color & type) so we can find you outside.");
    }
    // Scheduled pickup ("pickup for later") — validated again on the server.
    let scheduledFor: string | undefined;
    if (fulfillment === "pickup" && pickupWhen === "later") {
      const iso = buildScheduledIso();
      if (!iso) return setError("Please choose a pickup time.");
      const problem = validatePickupTime(iso, new Date(), hoursCfg);
      if (problem) return setError(problem);
      scheduledFor = iso;
    }
    if (couponCode.trim() && !couponApplied) {
      return setError("Tap Apply next to your coupon code first, or clear the code.");
    }
    if (couponApplied && couponCheck && !couponCheck.ok) {
      return setError(couponCheck.error);
    }
    if (placingRef.current) return;
    placingRef.current = true;
    setPlacing(true);
    try {
      // Attach the account session (if any) so the order is saved to the
      // customer's history. Guests send no header and stay anonymous.
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      let orderGuest = true;
      try {
        const client = getBrowserClient();
        const { data } = client ? await client.auth.getSession() : { data: { session: null } };
        const token = data.session?.access_token;
        if (token) {
          headers.Authorization = `Bearer ${token}`;
          orderGuest = false;
        }
      } catch {
        /* proceed as guest */
      }
      const res = await fetch("/api/checkout", {
        method: "POST",
        headers,
        body: JSON.stringify({
          items: lines.map((l) => ({
            id: l.item.id,
            qty: l.qty,
            ...(l.cartLine.options.length > 0
              ? {
                  options: l.cartLine.options.map((o) => ({
                    group: o.group,
                    name: o.name,
                  })),
                }
              : {}),
            ...(l.cartLine.instructions
              ? { instructions: l.cartLine.instructions }
              : {}),
          })),
          customer_name: fullName,
          customer_phone: phone.trim(),
          fulfillment,
          delivery_address: fulfillment === "delivery" ? address.trim() : undefined,
          car_description: fulfillment === "curbside" ? car.trim() : undefined,
          delivery_quote_id:
            fulfillment === "delivery" && fee.kind === "ok" ? fee.quote_id : undefined,
          note: note.trim() || undefined,
          sms_consent: smsConsent,
          ...(tipCustom && Number.isFinite(tipCustomCents)
            ? { tip_custom_cents: tipCustomCents }
            : { tip_percent: tipPercent }),
          ...(usePoints ? { use_points: true } : {}),
          ...(giftCode.trim() ? { gift_card_code: giftCode.trim() } : {}),
          ...(couponApplied && couponPreview > 0
            ? { coupon_code: normalizeCouponCode(couponCode) }
            : {}),
          ...(scheduledFor ? { scheduled_for: scheduledFor } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok && data.code === "quote_expired") {
        // Refresh the quote so the customer sees and confirms the new
        // total before paying — never charge a silently changed fee.
        // Back to step 1, where the refreshed fee and this message show.
        setQuoteNonce((n) => n + 1);
        setCheckoutStep(1);
        throw new Error(
          "The delivery quote expired — we refreshed the fee. Please review the new total, then place the order again."
        );
      }
      if (!res.ok) throw new Error(data.error || "Checkout failed");
      // Remember this order (fulfillment + phone) so the confirmation
      // banner can offer the curbside "I'm here" button — including
      // after the Stripe redirect reloads the page.
      const placed = {
        id: data.order_id as number,
        fulfillment,
        phone: phone.trim(),
        car: fulfillment === "curbside" ? car.trim() : "",
        scheduled_for: scheduledFor ?? "",
        total_cents: total,
        guest: orderGuest,
      };
      setLastOrder(placed);
      try {
        sessionStorage.setItem("mm_last_order", JSON.stringify(placed));
      } catch {
        /* in-memory state still covers the test-mode path */
      }
      if (data.paid) {
        funnelPaid(data.order_id as number, total, fulfillment);
        setSuccessOrder(data.order_id as number);
        setCart([]); clearCart(); setShowCheckout(false);
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }
      if (data.url) {
        window.location.href = data.url as string;
        return;
      }
      if (data.test_mode) {
        const payRes = await fetch("/api/test-pay", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ order_id: data.order_id }),
        });
        if (!payRes.ok) throw new Error("Test payment failed");
        funnelPaid(data.order_id as number, total, fulfillment);
        setSuccessOrder(data.order_id as number);
        setCart([]);
        clearCart();
        setShowCheckout(false);
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong. Please try again.");
    } finally {
      placingRef.current = false;
      setPlacing(false);
    }
  }

  // ---- menu filtering (sidebar + search) -----------------------------------
  const q = query.trim().toLowerCase();
  const searching = q.length > 0;
  const matches = (m: MenuItem) =>
    !searching ||
    m.name.toLowerCase().includes(q) ||
    m.description.toLowerCase().includes(q);
  const visibleByCat = (cat: string) =>
    menu.filter((m) => m.category === cat && matches(m));

  // ---- category navigation: one stacked menu, rail = jump links --------
  // Lovable layout (owner, 2026-11-28): the menu ALWAYS renders every
  // category stacked with its heading (the old "All dishes" rendering is
  // now the only browsing mode). The rail — the desktop sidebar and the
  // mobile chips are the same buttons — jumps to a section instead of
  // filtering to it, and a scroll-spy keeps the pill highlighted on the
  // section in view. activeCat is only the highlighted pill now, never
  // a filter.
  const catSlug = (c: string) =>
    c.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const catSectionId = (c: string) => `cat-${catSlug(c)}`;
  const pendingJumpRef = useRef<string | null>(null);
  // While a programmatic jump's smooth scroll is travelling, the spy
  // would otherwise fight it and land on an in-between category.
  const spyHoldRef = useRef(0);

  const scrollToCat = (cat: string) => {
    spyHoldRef.current = Date.now() + 1000;
    if (cat === "All") {
      document
        .getElementById("menu-top")
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    const section = document.getElementById(catSectionId(cat));
    // The heading carries the --header-clear scroll-margin, so the
    // section lands clear of the sticky header.
    const target = section?.querySelector(".category-title") ?? section;
    target?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const jumpToCat = (cat: string) => {
    setActiveCat(cat);
    try {
      window.history.replaceState(
        null,
        "",
        cat === "All"
          ? window.location.pathname + window.location.search
          : `#${catSlug(cat)}`,
      );
    } catch {
      /* the URL hash is a nicety, never a blocker */
    }
    if (searching) {
      // While searching, the stack is replaced by the results list —
      // clear the query first; the effect below performs the jump once
      // the stacked sections are back in the DOM.
      pendingJumpRef.current = cat;
      setQuery("");
      return;
    }
    scrollToCat(cat);
  };

  // When a search clears (by hand or via a rail jump) the stacked menu
  // returns: land on the pending jump target, or the top of the menu.
  const prevSearchingRef = useRef(searching);
  useEffect(() => {
    const wasSearching = prevSearchingRef.current;
    prevSearchingRef.current = searching;
    if (!wasSearching || searching) return;
    const target = pendingJumpRef.current ?? "All";
    pendingJumpRef.current = null;
    if (target === "All") setActiveCat("All");
    const raf = requestAnimationFrame(() => scrollToCat(target));
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searching]);

  // Deep link: /menu#sandwiches (or ?cat=Sandwiches) lands scrolled to
  // that section once the stack has rendered.
  useEffect(() => {
    const fromHash = window.location.hash.replace(/^#/, "");
    const fromParam = new URLSearchParams(window.location.search).get("cat");
    const wanted = fromHash || (fromParam ? catSlug(fromParam) : "");
    if (!wanted) return;
    const cat = categories.find((c) => catSlug(c) === wanted);
    if (!cat) return;
    setActiveCat(cat);
    const t = setTimeout(() => scrollToCat(cat), 60);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Scroll-spy: the active pill is the last category whose heading has
  // scrolled past the sticky-header line; above the first heading it is
  // "All dishes". A scroll handler (rAF-throttled) — deterministic at
  // the top and bottom of the stack, where an IntersectionObserver
  // band can miss short first/last sections. Inert while searching.
  useEffect(() => {
    if (searching) return;
    let raf = 0;
    const compute = () => {
      raf = 0;
      if (Date.now() < spyHoldRef.current) return;
      const rootStyle = getComputedStyle(document.documentElement);
      const rootFont = parseFloat(rootStyle.fontSize) || 16;
      const clearVar = rootStyle.getPropertyValue("--header-clear").trim();
      const clearPx = clearVar.endsWith("rem")
        ? parseFloat(clearVar) * rootFont
        : parseFloat(clearVar) || 128;
      let current = "All";
      for (const c of categories) {
        const section = document.getElementById(catSectionId(c));
        const heading = section?.querySelector(".category-title") ?? section;
        if (heading && heading.getBoundingClientRect().top <= clearPx + 4) {
          current = c;
        }
      }
      setActiveCat((prev) => (prev === current ? prev : current));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(compute);
    };
    compute();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [searching, categories]);

  function renderCard(m: MenuItem) {
    const soldOut = unavailableSet.has(m.id);
    const hasOptions = (m.option_groups?.length ?? 0) > 0;
    const qty = plainQty(m.id);
    const inCart = totalQtyFor(m.id);
    return (
      <article className="card" key={m.id}>
        <div className="card-photo">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={dishPhotos[m.id] ?? m.image}
            alt={m.name}
            loading="lazy"
            onClick={hasOptions ? () => setPopupItem(m) : undefined}
            style={hasOptions ? { cursor: "pointer" } : undefined}
            onError={(e) => {
              (e.target as HTMLImageElement).style.visibility = "hidden";
            }}
          />
          {m.number && <span className="card-num">{m.number}</span>}
        </div>
        <div className="card-body">
          <h3>{m.name}</h3>
          <p>{displayDrinkLabel(m.description)}</p>
          <div className="price-row">
            <span className="price">
              {hasOptions && <span className="from">from </span>}
              {formatCents(m.price_cents)}
            </span>
            {soldOut ? (
              <>
                <span className="soldout-badge">Sold out</span>
                {qty > 0 && (
                  <span className="qty-controls">
                    <button type="button" onClick={() => setPlainQty(m, qty - 1)} aria-label="Remove one">
                      −
                    </button>
                    <span className="count">{qty}</span>
                  </span>
                )}
              </>
            ) : hasOptions ? (
              <button type="button" className="add-btn" onClick={() => setPopupItem(m)}>
                {inCart > 0 ? `Add more · ${inCart} in cart` : "+ Add"}
              </button>
            ) : orderingClosed && qty === 0 ? (
              <button type="button" className="add-btn" disabled>
                Closed
              </button>
            ) : qty === 0 ? (
              <button type="button" className="add-btn" onClick={(e) => handleQuickAdd(e, m, 1)}>
                + Add
              </button>
            ) : (
              <span className="qty-controls">
                <button type="button" onClick={() => setPlainQty(m, qty - 1)} aria-label="Remove one">
                  −
                </button>
                <span className="count">{qty}</span>
                <button type="button" onClick={(e) => handleQuickAdd(e, m, qty + 1)} aria-label="Add one">
                  +
                </button>
              </span>
            )}
          </div>
        </div>
      </article>
    );
  }

  // Cart lines for the checkout panel. Step 1 (details) keeps the
  // quantity steppers + Remove; step 2 (review) shows the same lines
  // read-only, with their options and per-line totals.
  const renderLines = (editable: boolean) =>
    lines.map((l) => (
      <div className="cart-line-wrap" key={l.key}>
        <div className="cart-line">
          {editable && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              className="line-photo"
              src={dishPhotos[l.item.id] ?? l.item.image}
              alt=""
            />
          )}
          <span>
            {l.qty} × {l.item.name}
          </span>
          <span>{formatCents(l.line_total_cents)}</span>
        </div>
        {l.cartLine.options.length > 0 && (
          <div className="line-options">
            {l.cartLine.options.map((o) => (
              <span key={`${o.group}::${o.name}`}>
                • {displayDrinkLabel(o.name)}
                {o.price_delta_cents > 0
                  ? ` (+${formatCents(o.price_delta_cents)})`
                  : ""}
              </span>
            ))}
          </div>
        )}
        {l.cartLine.instructions && (
          <div className="line-note">“{l.cartLine.instructions}”</div>
        )}
        {editable && (
          <div className="line-controls">
            <span className="qty-controls small">
              <button type="button" onClick={() => setLineQty(l.key, l.qty - 1)} aria-label="One less">
                −
              </button>
              <span className="count">{l.qty}</span>
              <button type="button" onClick={() => setLineQty(l.key, l.qty + 1)} aria-label="One more">
                +
              </button>
            </span>
            <button
              type="button"
              className="auth-link"
              onClick={() => setLineQty(l.key, 0)}
            >
              Remove
            </button>
          </div>
        )}
      </div>
    ));

  // Review-screen summary rows (reference-site style): what was chosen
  // in Details, each with an Edit jump back to the details screen.
  const reviewScheduledIso =
    fulfillment === "pickup" && pickupWhen === "later" ? buildScheduledIso() : null;
  const reviewSummaryJsx = (
    <div className="review-summary">
      <div className="review-row">
        <div>
          <strong>
            {fulfillment === "delivery"
              ? "🛵 Delivery"
              : fulfillment === "curbside"
                ? "🚗 Curbside pickup"
                : "🏃 Pickup at Madinah Market"}
          </strong>
          <span>
            {fulfillment === "delivery"
              ? address || "—"
              : fulfillment === "curbside"
                ? car || "—"
                : "3126 S Parker Rd, Aurora, CO 80014"}
          </span>
        </div>
        <button type="button" className="auth-link" onClick={() => setCheckoutStep(1)}>
          Edit
        </button>
      </div>
      <div className="review-row">
        <div>
          <strong>
            🕙 {fulfillment === "pickup" && pickupWhen === "later"
              ? reviewScheduledIso
                ? formatPickupWhenLabel(reviewScheduledIso)
                : "Choose a time"
              : "As soon as possible"}
          </strong>
          <span>{fulfillment === "delivery" ? "Delivery time" : "Pickup time"}</span>
        </div>
        <button type="button" className="auth-link" onClick={() => setCheckoutStep(1)}>
          Edit
        </button>
      </div>
      <div className="review-row">
        <div>
          <strong>👤 {`${firstName} ${lastName}`.trim() || "—"}</strong>
          <span>{phone || "—"}</span>
        </div>
        <button type="button" className="auth-link" onClick={() => setCheckoutStep(1)}>
          Edit
        </button>
      </div>
    </div>
  );

  // Totals block — the exact same rows, in the established order, on
  // both checkout steps (display only; the server recomputes at
  // placement). The Delivery fee is the ONE merged customer line.
  const breakdownJsx = (
    <div className="breakdown">
      <div className="row">
        <span>Subtotal</span>
        <span>{formatCents(subtotal)}</span>
      </div>
      {freeSodaEarned && (
        <div className="row">
          <span>🥤 {freeSodaName(promoSubtotal, fulfillment)}</span>
          <span>$0.00</span>
        </div>
      )}
      {welcomeEarned && (
        <div className="row">
          <span>🥤 {WELCOME_SODA_NAME}</span>
          <span>$0.00</span>
        </div>
      )}
      {loyaltyPreview > 0 && (
        <div className="row">
          <span>⭐ Loyalty discount ({redeemBlocks * 50} pts)</span>
          <span>−{formatCents(loyaltyPreview)}</span>
        </div>
      )}
      {couponPreview > 0 && (
        <div className="row">
          <span>🎟️ Coupon WEEKEND5 (5% off)</span>
          <span>−{formatCents(couponPreview)}</span>
        </div>
      )}
      {serviceFeePreview > 0 && (
        <div className="row">
          <span>Service fee</span>
          <span>{formatCents(serviceFeePreview)}</span>
        </div>
      )}
      <div className="row">
        <span>Sales tax (8%)</span>
        <span>{formatCents(tax)}</span>
      </div>
      {fulfillment === "delivery" && (
        <div className="row">
          <span>Delivery fee</span>
          <span>
            {shipdayMode
              ? shipdayFreeDelivery
                ? "FREE 🎉"
                : formatCents(shipdayFeeCents)
              : fee.kind === "ok"
                ? fee.free_delivery
                  ? "FREE 🎉"
                  : formatCents(fee.delivery_charge_cents)
                : "—"}
          </span>
        </div>
      )}
      {tip > 0 && (
        <div className="row">
          <span>Tip</span>
          <span>{formatCents(tip)}</span>
        </div>
      )}
      <div className="row grand">
        <span>TOTAL</span>
        <span>{formatCents(total)}</span>
      </div>
      {giftPreview > 0 && (
        <>
          <div className="row"><span>🎁 Gift card</span><span>−{formatCents(giftPreview)}</span></div>
          <div className="row grand"><span>Pay by card</span><span>{formatCents(duePreview)}</span></div>
        </>
      )}
    </div>
  );

  return (
    <>
      {testMode && (
        <div className="testmode-banner">
          TEST MODE — no real payment is taken. Orders are marked “test paid”.
        </div>
      )}

      {orderingClosed && (
        <div className="closed-banner">
          🔴 Online ordering is closed right now — please call us at{" "}
          <a href="tel:+17207630786">720-763-0786</a>. You can still browse the menu.
        </div>
      )}

      {canSodaAvailable && (
        <div className="promo-box">
          <div className="promo-text">
            <strong>🥤 Create an account — first order $10+ gets 1 FREE Can Soda!</strong>
            <span>
              New account, first paid order with $10 or more of food
              (pickup or delivery). Added free — it will show on your ticket.
            </span>
          </div>
        </div>
      )}

      {promos.map((p) => {
        const dish = p.item_id ? menu.find((m) => m.id === p.item_id) : null;
        return (
          <div className="promo-box" key={p.id}>
            {dish && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={dishPhotos[dish.id] ?? dish.image} alt={dish.name} />
            )}
            <div className="promo-text">
              <strong>🎁 {displayDrinkLabel(p.title)}</strong>
              {p.body && <span>{displayDrinkLabel(p.body)}</span>}
              {dish && (
                <span className="promo-dish">
                  {dish.name} · {formatCents(dish.price_cents)}
                </span>
              )}
            </div>
          </div>
        );
      })}

      <main className="wrap wrap-wide">
        {successOrder !== null && (
          <div className="success-banner">
            ✅{" "}
            <strong>
              Order{" "}
              {formatMonthlyOrderNumber({
                id: successOrder,
                monthly_key: successMonthly?.monthly_key ?? null,
                monthly_number: successMonthly?.monthly_number ?? null,
              })}{" "}
              received!
            </strong>{" "}
            Thank you — we are on it.
            {lastOrder?.id === successOrder && lastOrder.scheduled_for && (
              <>
                <br />
                ⏰ Pickup: <strong>{formatPickupWhenLabel(lastOrder.scheduled_for)}</strong>
              </>
            )}
            <br />
            <Link href={`/track?order=${successOrder}`}>Track your order →</Link>
            {lastOrder?.id === successOrder && lastOrder.fulfillment === "curbside" && (
              <CurbsideHere
                orderId={successOrder}
                phone={lastOrder.phone}
                alreadyHere={false}
                carDescription={lastOrder.car || null}
              />
            )}
            {lastOrder?.id === successOrder &&
              typeof lastOrder.total_cents === "number" &&
              Math.floor(lastOrder.total_cents / 200) > 0 && (
                <>
                  <br />
                  {lastOrder.guest ? (
                    <>
                      ⭐ You missed {Math.floor(lastOrder.total_cents / 200)} points on
                      this order — <Link href="/account">create a free account</Link>{" "}
                      before your next order and start earning money off.
                    </>
                  ) : (
                    <>
                      ⭐ You earned {Math.floor(lastOrder.total_cents / 200)} points on
                      this order.
                    </>
                  )}
                </>
              )}
          </div>
        )}

        {qrSource && !showCheckout && (
          <div className="qr-note">👋 Order here — no app download needed. Pay online, we’ll handle the rest.</div>
        )}

        {installEvent && !showCheckout && (
          <div className="install-row">
            <button
              type="button"
              onClick={async () => {
                await installEvent.prompt();
                setInstallEvent(null);
              }}
            >
              📲 Install the Madinah app
            </button>
          </div>
        )}

        <div
          className={showCheckout ? "menu-layout checkout-open" : "menu-layout"}
          id="menu-top"
        >
          <aside className="menu-sidebar">
            <button
              type="button"
              className={activeCat === "All" ? "active" : ""}
              onClick={() => jumpToCat("All")}
            >
              All dishes
            </button>
            {categories.map((c) => (
              <button
                key={c}
                type="button"
                className={activeCat === c ? "active" : ""}
                onClick={() => jumpToCat(c)}
              >
                {c}
              </button>
            ))}
            <div className="sidebar-account">
              {accountName ? (
                <Link href="/account">👤 {accountName}</Link>
              ) : (
                <Link href="/account">👤 Log in</Link>
              )}
            </div>
          </aside>

          <div className="menu-main">
            <div className="menu-search">
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="🔍 Search the menu — try “kabob” or “falafel”"
                aria-label="Search the menu"
              />
            </div>

            {searching ? (
              <section>
                <h2 className="category-title">
                  Results for “{query.trim()}” ({menu.filter(matches).length})
                </h2>
                <div className="menu-grid">{menu.filter(matches).map(renderCard)}</div>
                {menu.filter(matches).length === 0 && (
                  <p>No dishes match — try another word, or browse the categories.</p>
                )}
              </section>
            ) : (
              categories.map((category) => (
                <section
                  key={category}
                  id={catSectionId(category)}
                  data-cat={category}
                >
                  <h2 className="category-title">{category}</h2>
                  <div className="menu-grid">{visibleByCat(category).map(renderCard)}</div>
                </section>
              ))
            )}
          </div>

          {/* Lovable port round 2: always-visible bag panel (wide
              desktop only — CSS hides it below 1200px, where the
              floating cart bar stays the path). It reads the SAME cart
              state, line renderer, totals block and checkout opener
              as the bag step; nothing is recomputed here. */}
          <aside className="bag-panel" aria-label="Your bag">
            <div className="bag-panel-head">
              <h3>Your bag</h3>
              <span className="bag-panel-count">
                {itemCount} item{itemCount === 1 ? "" : "s"}
              </span>
            </div>
            <div className="bag-toggle" role="group" aria-label="Order type">
              <button
                type="button"
                aria-pressed={fulfillment === "pickup"}
                className={fulfillment === "pickup" ? "active" : ""}
                disabled={pickupOff}
                onClick={() => setFulfillment("pickup")}
              >
                Pickup{pickupOff ? " (off)" : ""}
              </button>
              <button
                type="button"
                aria-pressed={fulfillment === "delivery"}
                className={fulfillment === "delivery" ? "active" : ""}
                disabled={deliveryOff}
                onClick={() => setFulfillment("delivery")}
              >
                Delivery{deliveryOff ? " (off)" : ""}
              </button>
            </div>
            {lines.length === 0 ? (
              <p className="bag-panel-empty">
                Your bag is empty — add something tasty from the menu.
              </p>
            ) : (
              <>
                {pointsNudgeJsx}
                <div className="bag-panel-lines">{renderLines(true)}</div>
                {freeSodaJsx}
                {completeMealJsx}
                {breakdownJsx}
                {orderingClosed ? (
                  <div className="bag-panel-checkout bag-panel-checkout--static">
                    🔴 Ordering closed
                  </div>
                ) : (
                  <button
                    type="button"
                    className="bag-panel-checkout"
                    onClick={() => openCheckoutRef.current()}
                  >
                    Checkout · {formatCents(total)}
                  </button>
                )}
              </>
            )}
          </aside>
        </div>

        {showCheckout && (
          <section
            className="panel checkout-sheet"
            id="checkout"
            style={
              sheetBox
                ? { top: sheetBox.top, height: sheetBox.height }
                : undefined
            }
          >
            <div
              className={
                checkoutStep === 0
                  ? "sheet-inner sheet-inner--wide"
                  : "sheet-inner"
              }
            >
            <div className="panel-head">
              <h3>
                {checkoutStep === 0
                  ? "Your bag"
                  : checkoutStep === 1
                    ? "Checkout"
                    : "Review your order"}
              </h3>
              {checkoutStep === 0 ? (
                <button
                  type="button"
                  className="back-link"
                  onClick={() => {
                    setShowCheckout(false);
                    setTimeout(
                      () =>
                        document
                          .getElementById("menu-top")
                          ?.scrollIntoView({ behavior: "smooth" }),
                      50
                    );
                  }}
                >
                  ← Back to menu
                </button>
              ) : (
                <button
                  type="button"
                  className="back-link"
                  onClick={() => {
                    setError("");
                    setCheckoutStep(checkoutStep === 2 ? 1 : 0);
                  }}
                >
                  {checkoutStep === 2 ? "← Back to details" : "← Back to bag"}
                </button>
              )}
            </div>
            <div className="checkout-scroll" ref={checkoutScrollRef}>
            {checkoutStep === 0 && (
              <div className="bag-layout">
                <div className="bag-lines">
                  {renderLines(true)}
                  {lines.length > 0 && freeSodaJsx}
                  {completeMealJsx}
                  {lines.length === 0 && (
                    <p>Your bag is empty — go back to the menu and add something tasty.</p>
                  )}
                </div>
                {lines.length > 0 && (
                  <aside className="bag-summary">
                    {pointsNudgeJsx}
                    <div className="bag-howto">
                      <h4>How to get it</h4>
                      {reviewSummaryJsx}
                    </div>
                    <div className="bag-tip">
                      <h4>Add a tip</h4>
                      <div className="tip-tiles">
                        {[10, 15, 20].map((pct) => (
                          <button
                            type="button"
                            key={pct}
                            className={
                              "tip-tile" +
                              (!tipCustom && tipPercent === pct ? " on" : "")
                            }
                            onClick={() => {
                              setTipPercent(pct);
                              setTipCustom("");
                            }}
                          >
                            <strong>{pct}%</strong>
                            <small>
                              {formatCents(Math.round((subtotal * pct) / 100))}
                            </small>
                          </button>
                        ))}
                        <button
                          type="button"
                          className={
                            "tip-tile" +
                            (!tipCustom && tipPercent === 0 ? " on" : "")
                          }
                          onClick={() => {
                            setTipPercent(0);
                            setTipCustom("");
                          }}
                        >
                          <strong>No tip</strong>
                          <small>$0.00</small>
                        </button>
                      </div>
                      {tipCustom && (
                        <p className="bag-tip-note">
                          Custom tip: {formatCents(tip)} — you can change it
                          on the next screen.
                        </p>
                      )}
                    </div>
                    {breakdownJsx}
                  </aside>
                )}
              </div>
            )}
            {checkoutStep === 2 && (
              <>
                {reviewSummaryJsx}
                {renderLines(false)}
                {breakdownJsx}
                {error && <div className="form-error">{error}</div>}
              </>
            )}

            {checkoutStep === 1 && (
              <>
            {!accountEmail ? (
              <div className="auth-box">
                <strong>⭐ Optional: sign in for points &amp; free soda — or just order below as guest</strong>
                {earnPreview > 0 && (
                  <div className="fee-msg">
                    ⭐ Sign in to earn {earnPreview} point{earnPreview === 1 ? "" : "s"} on
                    this order — points turn into money off your food.
                  </div>
                )}
                <div className="toggle-row">
                  <button
                    type="button"
                    className={siOpen ? "active" : ""}
                    onClick={() => setSiOpen(true)}
                  >
                    🔑 Sign in
                  </button>
                  <button
                    type="button"
                    onClick={() => setSiOpen(false)}
                  >
                    👤 Order as guest below
                  </button>
                </div>
                <button type="button" className="google-btn" onClick={googleSignIn}>
                  Sign in with Google
                </button>
                {siOpen && (
                  <div>
                    <div className="field">
                      <label htmlFor="si-email">Email</label>
                      <input
                        id="si-email"
                        type="email"
                        value={siEmail}
                        onChange={(e) => setSiEmail(e.target.value)}
                        autoComplete="email"
                      />
                    </div>
                    <div className="field">
                      <label htmlFor="si-password">Password</label>
                      <input
                        id="si-password"
                        type="password"
                        value={siPassword}
                        onChange={(e) => setSiPassword(e.target.value)}
                        autoComplete="current-password"
                      />
                    </div>
                    {siError && <div className="fee-msg err">{siError}</div>}
                    <button
                      type="button"
                      className="checkout-btn"
                      disabled={siBusy || !siEmail || !siPassword}
                      onClick={inlineSignIn}
                    >
                      {siBusy ? "Signing in…" : "Sign in & continue"}
                    </button>
                    <div className="fee-msg">
                      New here? <Link href="/account">Create an account</Link> — it takes 30
                      seconds.
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="auth-box">
                <div className="fee-msg ok">
                  ✓ Signed in as {accountEmail} — your saved details are filled in below, and
                  this order will be saved to your account.
                  {earnPreview > 0 &&
                    ` It earns you ${earnPreview} point${earnPreview === 1 ? "" : "s"} ⭐.`}
                </div>
                <button type="button" className="auth-link" onClick={inlineSignOut}>
                  Not you? Log out
                </button>
              </div>
            )}

            {formOpen && (
              <>
            <div className="toggle-row">
              <button
                type="button"
                className={fulfillment === "pickup" ? "active" : ""}
                onClick={() => setFulfillment("pickup")}
                disabled={pickupOff}
              >
                🏃 Pickup{pickupOff ? " (off)" : ""}
              </button>
              <button
                type="button"
                className={fulfillment === "curbside" ? "active" : ""}
                onClick={() => setFulfillment("curbside")}
                disabled={curbsideOff}
              >
                🚗 Curbside{curbsideOff ? " (off)" : ""}
              </button>
              <button
                type="button"
                className={fulfillment === "delivery" ? "active" : ""}
                onClick={() => setFulfillment("delivery")}
                disabled={deliveryOff}
              >
                🛵 Delivery{deliveryOff ? " (off)" : ""}
              </button>
            </div>
            <div className="fee-msg">
              {fulfillment === "delivery"
                ? `Delivery today: ${formatWindow(deliveryWins[denverParts(new Date()).dayIndex])}`
                : fulfillment === "curbside"
                  ? `Curbside today: ${formatWindow(pickupWins[denverParts(new Date()).dayIndex])} — order online, park outside, and we bring it to your car.`
                  : `Pickup today: ${formatWindow(pickupWins[denverParts(new Date()).dayIndex])}`}
            </div>

            {fulfillment === "pickup" && (
              <div className="field">
                <label>Pickup time</label>
                <div className="toggle-row">
                  <button
                    type="button"
                    className={pickupWhen === "asap" ? "active" : ""}
                    onClick={() => setPickupWhen("asap")}
                  >
                    ⚡ As soon as possible
                  </button>
                  <button
                    type="button"
                    className={pickupWhen === "later" ? "active" : ""}
                    onClick={() => setPickupWhen("later")}
                  >
                    ⏰ Schedule for later
                  </button>
                </div>
                {pickupWhen === "later" && (
                  <>
                    <div className="toggle-row">
                      <button
                        type="button"
                        className={pickupDay === "today" ? "active" : ""}
                        onClick={() => setPickupDay("today")}
                      >
                        Today
                      </button>
                      <button
                        type="button"
                        className={pickupDay === "tomorrow" ? "active" : ""}
                        onClick={() => setPickupDay("tomorrow")}
                      >
                        Tomorrow
                      </button>
                    </div>
                    <input
                      type="time"
                      value={pickupTime}
                      min={minutesToInputValue(pickupDayWin.open)}
                      max={minutesToInputValue(pickupDayWin.close)}
                      onChange={(e) => setPickupTime(e.target.value)}
                    />
                    <div className="fee-msg">
                      Pick any time {pickupDay} inside pickup hours (
                      {formatWindow(pickupDayWin)})
                      {pickupDay === "today"
                        ? " — e.g. in 2 or 3 hours."
                        : " — order today, pick up tomorrow."}
                    </div>
                  </>
                )}
              </div>
            )}

            <div className="field">
              <label>Add a tip (thank you!)</label>
              <div className="tip-row">
                {[0, 10, 15, 20].map((pct) => (
                  <button
                    type="button"
                    key={pct}
                    className={!tipCustom && tipPercent === pct ? "active" : ""}
                    onClick={() => {
                      setTipPercent(pct);
                      setTipCustom("");
                    }}
                  >
                    {pct === 0 ? "No tip" : `${pct}%`}
                  </button>
                ))}
              </div>
              <input
                className="tip-custom"
                type="number"
                min="0"
                step="0.5"
                placeholder="Custom $"
                value={tipCustom}
                onChange={(e) => setTipCustom(e.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="co-first">First name</label>
              <input
                id="co-first"
                value={firstName}
                onChange={(e) => setFirstName(e.target.value)}
                autoComplete="given-name"
              />
            </div>
            <div className="field">
              <label htmlFor="co-last">Last name</label>
              <input
                id="co-last"
                value={lastName}
                onChange={(e) => setLastName(e.target.value)}
                autoComplete="family-name"
              />
            </div>
            <div className="field">
              <label htmlFor="co-phone">Phone number</label>
              <input
                id="co-phone"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                autoComplete="tel"
                inputMode="tel"
              />
            </div>
            {fulfillment === "delivery" ? (
              <div className="field">
                <label htmlFor="co-address">Delivery address</label>
                <input
                  id="co-address"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  placeholder="Street address, city, ZIP"
                  autoComplete="street-address"
                />
                {shipdayMode ? (
                  <div className="fee-msg ok">
                    {shipdayFreeDelivery
                      ? `🎉 Free delivery applied — your order reached ${formatCents(
                          fees?.free_delivery.threshold_cents ?? 0
                        )}!`
                      : `✅ Delivery fee ${formatCents(shipdayFeeCents)}${
                          fdHintCents
                            ? ` — add ${formatCents(fdHintCents)} more and your delivery is FREE 🎉`
                            : ""
                        }`}
                  </div>
                ) : (
                  <>
                {fee.kind === "loading" && <div className="fee-msg">Checking delivery fee…</div>}
                {fee.kind === "ok" && (
                  <div className="fee-msg ok">
                    {fee.free_delivery
                      ? `🎉 Free delivery applied — your order reached ${formatCents(
                          fees?.free_delivery.threshold_cents ?? 0
                        )}!`
                      : `✅ Delivery fee ${formatCents(fee.delivery_charge_cents)}${
                          fdHintCents
                            ? ` — add ${formatCents(fdHintCents)} more and your delivery is FREE 🎉`
                            : ""
                        }`}
                    {fee.label ? ` — ${fee.label}` : ""}
                  </div>
                )}
                {fee.kind === "far" && <div className="fee-msg err">{fee.message}</div>}
                {fee.kind === "not_found" && (
                  <div className="fee-msg err">We could not find that address — please check it.</div>
                )}
                {fee.kind === "expired" && (
                  <div className="fee-msg">Your delivery quote expired — refreshing the fee…</div>
                )}
                {fee.kind === "error" && (
                  <div className="fee-msg err">
                    {fee.message}{" "}
                    <button
                      type="button"
                      className="linklike"
                      onClick={() => setQuoteNonce((n) => n + 1)}
                    >
                      Try again
                    </button>
                  </div>
                )}
                  </>
                )}
              </div>
            ) : (
              <>
                {fulfillment === "curbside" && (
                  <div className="field">
                    <label htmlFor="co-car">Your car (color &amp; type)</label>
                    <input
                      id="co-car"
                      value={car}
                      onChange={(e) => setCar(e.target.value)}
                      placeholder="e.g. Red Toyota Camry"
                      autoComplete="off"
                    />
                    <div className="fee-msg">
                      So we can find you outside — park, tap “I&apos;m here” after
                      paying, and we&apos;ll bring your order out.
                    </div>
                  </div>
                )}
                <div className="field">
                  <label htmlFor="co-note">
                    {fulfillment === "curbside" ? "Note (optional)" : "Pickup note (optional)"}
                  </label>
                  <input
                    id="co-note"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="e.g. ready in 20 minutes"
                  />
                </div>
              </>
            )}

            <div className="field">
              <label htmlFor="co-coupon">🎟️ Coupon code (optional)</label>
              <div style={{ display: "flex", gap: "0.5rem" }}>
                <input id="co-coupon" value={couponCode} placeholder="WEEKEND5"
                  onChange={(e) => { setCouponCode(e.target.value); setCouponApplied(false); setCouponMsg(""); }} style={{ flex: 1 }} />
                <button type="button" className="auth-link" disabled={!couponCode.trim()} onClick={() => {
                  const check = validateWeekend5({
                    code: normalizeCouponCode(couponCode),
                    fulfillment,
                    eligible_subtotal_cents: couponEligible,
                  });
                  if (check.ok) {
                    setCouponApplied(true);
                    setCouponMsg(`Coupon WEEKEND5 applied: −${formatCents(check.discount_cents)} (5% off) + 4 FREE Can Soda. Expires Sunday Jan 3, 6:45 PM.`);
                  } else {
                    setCouponApplied(false);
                    setCouponMsg(check.error);
                  }
                }}>Apply</button>
              </div>
              {couponMsg && <div className="fee-msg">{couponMsg}</div>}
              {couponApplied && couponCheck && !couponCheck.ok && (
                <div className="fee-msg">{couponCheck.error}</div>
              )}
            </div>
            <div className="field">
              <label htmlFor="co-gift">🎁 Gift card code (optional)</label>
              <div style={{ display: "flex", gap: "0.5rem" }}>
                <input id="co-gift" value={giftCode} placeholder="MADINAH-XXXX-XXXX-XXXX-XXXX"
                  onChange={(e) => { giftCodeRef.current = e.target.value; setGiftCode(e.target.value); setGiftBalance(null); setGiftMsg(""); }} style={{ flex: 1 }} />
                <button type="button" className="auth-link" disabled={!giftCode.trim()} onClick={async () => {
                  const code = giftCode.trim();
                  try {
                    const r = await fetch(`/api/gift-card?code=${encodeURIComponent(code)}`);
                    const d = await r.json();
                    if (code !== giftCodeRef.current.trim()) return;
                    if (r.ok && d.balance_cents > 0) { setGiftBalance(d.balance_cents); setGiftMsg(`Balance ${formatCents(d.balance_cents)} — applied at payment.`); }
                    else { setGiftBalance(null); setGiftMsg(r.ok ? "Gift card balance is $0." : d.error || "Gift card not found."); }
                  } catch {
                    if (code !== giftCodeRef.current.trim()) return;
                    setGiftBalance(null); setGiftMsg("Could not check gift card. Try again.");
                  }
                }}>Apply</button>
              </div>
              {giftMsg && <div className="fee-msg">{giftMsg}</div>}
            </div>
            {accountEmail && pointsBalance !== null && (
              <div className="auth-box">
                {pointsGate && !pointsGate.unlocked ? (
                  <span>
                    🔒 You have <strong>{pointsBalance} points</strong> — points
                    unlock when you spend $100 in a month. You&apos;ve spent{" "}
                    <strong>{formatCents(pointsGate.monthSpentCents)}</strong>{" "}
                    this month —{" "}
                    <strong>
                      {formatCents(pointsGate.remainingToUnlockCents)}
                    </strong>{" "}
                    to go.
                  </span>
                ) : pointsBalance >= 50 ? (
                  <label style={{ display: "flex", gap: "0.5rem", alignItems: "center", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={usePoints}
                      onChange={(e) => setUsePoints(e.target.checked)}
                    />
                    <span>
                      ⭐ Use my points — you have <strong>{pointsBalance} pts</strong>
                      {redeemBlocks > 0 && usePoints
                        ? ` · ${formatCents(loyaltyPreview)} off applied`
                        : ` · ${formatCents(Math.min(Math.floor(pointsBalance / 50) * 200, Math.floor(subtotal / 200) * 200))} off available`}
                    </span>
                  </label>
                ) : (
                  <span>
                    ⭐ You have <strong>{pointsBalance} points</strong> — earn{" "}
                    {50 - pointsBalance} more for $2.00 off.
                  </span>
                )}
              </div>
            )}

            {breakdownJsx}

            {error && <div className="form-error">{error}</div>}
              </>
            )}
              </>
            )}
            </div>
            {itemCount > 0 &&
              checkoutStep === 0 &&
              (orderingClosed ? (
                <div className="sheet-bar sheet-bar--center sheet-bar--static">
                  🔴 Ordering closed
                </div>
              ) : (
                <button
                  type="button"
                  className="sheet-bar"
                  onClick={() => setCheckoutStep(1)}
                >
                  <span>Checkout</span>
                  <span>{formatCents(subtotal)}</span>
                </button>
              ))}
            {(checkoutStep === 1 || checkoutStep === 2) && (
              <div className="sms-consent-card">
                <label htmlFor="co-sms" className="sms-consent-row">
                  <input
                    id="co-sms"
                    type="checkbox"
                    checked={smsConsent}
                    onChange={(e) => setSmsConsent(e.target.checked)}
                  />
                  <span>
                    📱 <strong>Optional:</strong> Text me updates about my
                    order (confirmation, ready-for-pickup, and delivery
                    updates).
                  </span>
                </label>
                <p className="sms-consent-legal">
                  Consent is not a condition of purchase — you can order
                  without agreeing to texts. Message frequency varies; msg
                  &amp; data rates may apply. Reply STOP to opt out, HELP for
                  help.{" "}
                  <a href="/privacy" target="_blank" rel="noreferrer">
                    Privacy Policy
                  </a>{" "}
                  ·{" "}
                  <a href="/terms" target="_blank" rel="noreferrer">
                    Terms &amp; Conditions
                  </a>
                </p>
              </div>
            )}
            {checkoutStep === 1 &&
              (orderingClosed ? (
                <div className="sheet-bar sheet-bar--center sheet-bar--static">
                  🔴 Ordering closed — please call 720-763-0786
                </div>
              ) : (
                <button
                  type="button"
                  className="sheet-bar sheet-bar--center"
                  disabled={!formOpen || checkoutBlocked || lines.length === 0}
                  onClick={() => {
                    goToReview();
                    setTimeout(
                      () =>
                        document
                          .querySelector(".form-error")
                          ?.scrollIntoView({ behavior: "smooth", block: "center" }),
                      120
                    );
                  }}
                >
                  Review order →
                </button>
              ))}
            {checkoutStep === 2 && (
              <button
                type="button"
                className="sheet-bar"
                disabled={placing || orderingClosed || lines.length === 0}
                onClick={() => {
                  void placeOrder();
                  setTimeout(
                    () =>
                      document
                        .querySelector(".form-error")
                        ?.scrollIntoView({ behavior: "smooth", block: "center" }),
                    120
                  );
                }}
              >
                <span>{placing ? "Placing order…" : "Place order"}</span>
                <span>{formatCents(giftPreview > 0 ? duePreview : total)}</span>
              </button>
            )}
            </div>
          </section>
        )}
      </main>

      {!showCheckout && (
      <footer className="site-footer">
        <div className="footer-grid">
          <div className="footer-col">
            <p className="footer-name">Madinah Market</p>
            <span className="footer-halal">100% Halal</span>
            <p className="footer-line">📍 3126 S Parker Rd, Aurora, CO 80014</p>
            <a className="footer-line" href="tel:+17207630786">
              📞 720-763-0786
            </a>
            <p className="footer-note">Pickup and delivery available.</p>
          </div>
          <div className="footer-col">
            <p className="footer-head">🕙 Hours</p>
            <div className="footer-hours">
              <div>
                <span>Pickup · Mon–Sat</span>
                <span>{formatWindow(pickupWins[1])}</span>
              </div>
              <div>
                <span>Pickup · Sun</span>
                <span>{formatWindow(pickupWins[0])}</span>
              </div>
              <div>
                <span>Delivery · Mon–Sat</span>
                <span>{formatWindow(deliveryWins[1])}</span>
              </div>
              <div>
                <span>Delivery · Sun</span>
                <span>{formatWindow(deliveryWins[0])}</span>
              </div>
            </div>
          </div>
          <a
            className="footer-map"
            href="https://www.google.com/maps/search/?api=1&query=3126+S+Parker+Rd+Aurora+CO+80014"
            target="_blank"
            rel="noreferrer"
          >
            <span className="footer-map-pin" aria-hidden="true">
              📍
            </span>
            <span>Open in Maps</span>
          </a>
        </div>
        <p className="footer-legal">
          © {new Date().getFullYear()} Madinah Market · Aurora, Colorado
        </p>
      </footer>
      )}

      {popupItem && (
        <DishPopup
          item={popupItem}
          photo={dishPhotos[popupItem.id] ?? popupItem.image}
          soldOut={unavailableSet.has(popupItem.id)}
          orderingClosed={orderingClosed}
          onClose={() => setPopupItem(null)}
          onAdd={(qty, options, instructions) => {
            // Capture the popup photo BEFORE the popup closes (it
            // unmounts right after onAdd) so it can fly to the bag bar.
            const img = document.querySelector<HTMLImageElement>(
              ".popup-card img.popup-photo"
            );
            addLine(popupItem, qty, options, instructions);
            flyToBag(img, dishPhotos[popupItem.id] ?? popupItem.image);
          }}
        />
      )}

      {itemCount > 0 && !showCheckout && (
        <>
          <div className="cart-bar">
            <span className="total">
              🛒 {itemCount} item{itemCount === 1 ? "" : "s"} · Est. total {formatCents(estTotalNoTip)}
              <small>incl. tax &amp; fees · + tip at checkout</small>
            </span>
            {orderingClosed ? (
              <span>🔴 Ordering closed</span>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setShowCheckout(true);
                  setTimeout(() => document.getElementById("checkout")?.scrollIntoView({ behavior: "smooth" }), 50);
                }}
              >
                Checkout →
              </button>
            )}
          </div>
          <div className="cartbar-spacer" />
        </>
      )}

    </>
  );
}
