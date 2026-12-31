"use client";

// /admin — Madinah Operations panel (staff-only, same login as the
// kitchen). Mirrors the reference Operations admin: a left sidebar
// (SERVICE: Overview, Orders · MANAGE: Catalog, Operations · INSIGHT:
// Reports, Staff, Audit log, Security) with a list + editor workspace.
//
// Data: /api/admin (site state — switches, hours, promotions, menu) and
// /api/admin/panel (overview, orders, reports, staff, audit, catalog,
// security). Every call carries the staff token; the server re-checks
// the staff role on each request.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { getBrowserClient } from "@/lib/supabase/client";
import { formatCents, type MenuItem } from "@/lib/menu";
import { displayDrinkLabel } from "@/lib/drinkLabel";
import { minutesToInputValue, type HoursConfig } from "@/lib/hours";
import { deliveryStatusLabel } from "@/lib/deliveryStatus";
import { adminStatusLabel } from "@/lib/kitchenStatus";
import { formatMonthlyOrderNumber } from "@/lib/orderNumber";
import { orderSourceLabel } from "@/lib/orderSource";
import { orderLineDetail } from "@/lib/orderLineDetail";
import QrCode from "@/components/QrCode";

// Reserved dish_photos ids for the homepage hero (mirror lib/admin.ts —
// this client component cannot import the server-only module). They are
// not menu dishes; the homepage reads them by these exact keys.
const HERO_PHOTO_ID = "__hero__";
const HERO_VIDEO_ID = "__hero_video__";

// ---- shared types -----------------------------------------------------------

interface Promotion {
  id: number;
  title: string;
  body: string;
  active: boolean;
  item_id: string | null;
}

/** Kitchen printer / print-bridge view (staff state, no secrets). */
interface PrinterView {
  paired: boolean;
  connected: boolean;
  computer_name: string | null;
  last_seen_at: string | null;
  printers: { name: string; is_default: boolean; status: string }[];
  selected_printer: string | null;
  copies: number;
  pairing_code: string | null;
  pairing_expires_at: string | null;
  test_pending: boolean;
  last_error: string | null;
  parked_count: number;
  /** Print ON/OFF switch (absent in older payloads = ON). */
  enabled?: boolean;
}

/** Square Terminal / kiosk card-payment view (staff state, no secrets). */
interface SquareView {
  token_set: boolean;
  location_set: boolean;
  environment: "sandbox" | "production";
  device_id: string | null;
  configured: boolean;
}

interface SquareDeviceRow {
  id: string;
  name: string | null;
  product_type: string | null;
  status: string | null;
}

interface SquareCodeRow {
  id: string;
  code: string | null;
  status: string | null;
  device_id: string | null;
  product_type: string | null;
}

interface AdminState {
  settings: {
    ordering_enabled: boolean;
    pickup_enabled: boolean;
    delivery_enabled: boolean;
    curbside_enabled: boolean;
  };
  unavailable: string[];
  promotions: Promotion[];
  photos: Record<string, string>;
  hours: HoursConfig;
  delivery?: {
    max_miles: number;
    min_subtotal_cents: number;
    markup_flat_cents: number;
    markup_percent: number;
    /** Provider switch — absent in older payloads = DoorDash. */
    provider?: string;
    shipday_fee_cents?: number;
    /** House Delivery update — absent in older payloads (derived). */
    doordash_enabled?: boolean;
    shipday_enabled?: boolean;
    house_enabled?: boolean;
    house_tiers?: { miles: number; fee_cents: number }[];
  };
  fees?: {
    service_fee: {
      enabled: boolean;
      type: "percent" | "flat";
      percent: number;
      flat_cents: number;
    };
    free_delivery: { enabled: boolean; threshold_cents: number };
  };
  printer?: PrinterView;
  /** Fresh KDS ON/OFF switch (absent in older payloads = ON). */
  freshkds_enabled?: boolean;
  /** Square Terminal view (staff state, no secrets). */
  square?: SquareView;
  menu: { categories: string[]; items: MenuItem[] };
}

interface PanelOrderLine {
  id: string;
  name: string;
  qty: number;
  unit_price_cents: number;
  options?: { group: string; name: string; price_delta_cents: number }[];
  instructions?: string;
  line_total_cents: number;
}

interface PanelOrder {
  id: number;
  /** Monthly display number — absent until the monthly schema runs. */
  monthly_key?: string | null;
  monthly_number?: number | null;
  /** Order source — absent/null on orders before tracking existed. */
  source?: string | null;
  user_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  /** Twilio A2P consent saved at checkout — texts go out only when true. */
  sms_consent?: boolean | null;
  items_json: PanelOrderLine[];
  subtotal_cents: number;
  discount_cents: number;
  points_redeemed: number;
  tax_cents: number;
  delivery_fee_cents: number;
  tip_cents: number;
  total_cents: number;
  fulfillment: string;
  delivery_address: string | null;
  scheduled_for: string | null;
  payment_status: string;
  kitchen_status: string;
  shipday_status: string | null;
  /** Shipday's own order id — set when Shipday dispatched the order. */
  shipday_order_id?: string | null;
  created_at: string;
  // Stage 3 (DoorDash) — absent until supabase/stage3-schema.sql runs.
  delivery_provider?: string | null;
  delivery_external_id?: string | null;
  delivery_status?: string | null;
  delivery_quote_id?: string | null;
  delivery_error?: string | null;
  delivery_status_at?: string | null;
  delivery_markup_cents?: number;
  service_fee_cents?: number;
  free_delivery?: boolean;
  // Fresh KDS — absent until supabase/freshkds-schema.sql runs.
  freshkds_status?: string | null;
  freshkds_error?: string | null;
  freshkds_sent_at?: string | null;
  // Curbside — absent until supabase/curbside-schema.sql runs.
  car_description?: string | null;
  customer_here_at?: string | null;
  // Order note — absent until supabase/order-note-schema.sql runs.
  note?: string | null;
  // House Delivery — absent until supabase/house-delivery-schema.sql runs.
  driver_token?: string | null;
  // Live tracking — absent until supabase/live-tracking-schema.sql runs.
  delivery_tracking_url?: string | null;
  driver_lat?: number | null;
  driver_lng?: number | null;
  driver_loc_at?: string | null;
  delivery_quote?: {
    provider_mode: string;
    fee_cents: number;
    expires_at: string;
  } | null;
}

interface OverviewData {
  today: {
    date: string;
    orders: number;
    revenue_cents: number;
    avg_order_cents: number;
    by_status: Record<string, number>;
  };
  totals: { orders: number; revenue_cents: number; avg_order_cents: number };
  recent: PanelOrder[];
  audience: {
    rewards_members: number;
    members_with_points: number;
    app_installs: number | null;
  };
}

interface MonthlyTaxDay {
  date: string;
  orders: number;
  food_sales_cents: number;
  discount_cents: number;
  taxable_cents: number;
  tax_cents: number;
  delivery_fee_cents: number;
  service_fee_cents: number;
  tip_cents: number;
  total_cents: number;
}

interface MonthlyTaxReport {
  month: string;
  orders: number;
  food_sales_cents: number;
  discount_cents: number;
  taxable_cents: number;
  tax_cents: number;
  delivery_fee_cents: number;
  service_fee_cents: number;
  tip_cents: number;
  total_cents: number;
  avg_order_cents: number;
  pickup_orders: number;
  pickup_revenue_cents: number;
  delivery_orders: number;
  delivery_revenue_cents: number;
  by_source?: { source: string; label: string; orders: number; revenue_cents: number }[];
  days: MonthlyTaxDay[];
}

interface ReportsData {
  monthly?: MonthlyTaxReport[];
  days: { date: string; orders: number; revenue_cents: number }[];
  top_dishes: { name: string; qty: number; revenue_cents: number }[];
  totals: { orders: number; revenue_cents: number };
}

interface StaffData {
  people: {
    id: string;
    email: string | null;
    role: string;
    display_name: string | null;
    phone: string | null;
    created_at: string;
    last_sign_in_at: string | null;
  }[];
  emails_available: boolean;
}

interface AuditData {
  available: boolean;
  entries: {
    id: number;
    actor: string | null;
    action: string;
    detail: Record<string, unknown>;
    created_at: string;
  }[];
}

interface CatalogOptionChoice {
  name: string;
  price_delta_cents: number;
  hide_price?: boolean;
}

interface CatalogOptionGroup {
  name: string;
  single?: boolean;
  choices: CatalogOptionChoice[];
}

interface CatalogItem {
  id: string;
  number?: string;
  name: string;
  description: string;
  price_cents: number;
  category: string;
  image: string;
  station: string;
  option_groups: CatalogOptionGroup[];
}

/** Options editor draft: prices stay strings (dollars) until save. */
interface EdOptionChoice {
  name: string;
  price: string;
  hide_price: boolean;
}

interface EdOptionGroup {
  name: string;
  single: boolean;
  choices: EdOptionChoice[];
}

interface CatalogData {
  from_db: boolean;
  categories: { name: string; dish_count: number }[];
  items: CatalogItem[];
  unavailable: string[];
  photos: Record<string, string>;
}

interface SecurityData {
  supabase_configured: boolean;
  stripe_configured: boolean;
  test_mode: boolean;
  board_test_mode: boolean;
  shipday_configured: boolean;
  shipday_webhook_token_configured?: boolean;
  stripe_webhook_secret_configured?: boolean;
  square_webhook_key_configured?: boolean;
  cron_secret_configured?: boolean;
  // Stage 3.
  doordash_configured?: boolean;
  doordash_mode?: string;
  doordash_webhook_secret_configured?: boolean;
  twilio_configured?: boolean;
  freshkds_configured?: boolean;
}

type Section =
  | "Overview"
  | "Orders"
  | "Catalog"
  | "Operations"
  | "Reports"
  | "Gift Cards"
  | "Staff"
  | "Audit log"
  | "Security";

const NAV: { group: string; items: Section[] }[] = [
  { group: "Service", items: ["Overview", "Orders"] },
  { group: "Manage", items: ["Catalog", "Operations"] },
  { group: "Insight", items: ["Reports", "Gift Cards", "Staff", "Audit log", "Security"] },
];

// One-tap flow (2026-11-18): there is NO status step chain in this
// panel anymore. An order is "Accepted" from the moment it is paid
// until the kitchen's one tap completes it — see adminStatusLabel in
// lib/kitchenStatus, the single source of truth for the display label.

function fmtTime(iso: string): string {
  return new Date(iso).toLocaleString([], {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "America/Denver",
  });
}

function Icon({ d }: { d: string }) {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}

const ICONS: Record<Section, string> = {
  Overview: "M4 4h7v7H4zM13 4h7v4h-7zM13 10h7v10h-7zM4 13h7v7H4z",
  Orders: "M6 3h12v18l-2-1.5L14 21l-2-1.5L10 21l-2-1.5L6 21zM9 8h6M9 12h6",
  Catalog: "M4 6h16M4 12h16M4 18h10",
  Operations: "M5 7h14M5 12h14M5 17h14M8 5v4M16 10v4M11 15v4",
  Reports: "M4 20V10M10 20V4M16 20v-8M21 20H3",
  "Gift Cards": "M4 8h16v12H4zM12 8v12M4 12h16M12 8a3 3 0 1 1 3-3c0 2-3 3-3 3zm0 0a3 3 0 1 0-3-3c0 2 3 3 3 3z",
  Staff: "M16 19v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1M9.5 10a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM21 19v-1a4 4 0 0 0-3-3.85M15.5 3.15a3.5 3.5 0 0 1 0 6.7",
  "Audit log": "M12 3l7 3v5c0 5-3.5 8-7 10-3.5-2-7-5-7-10V6zM9 12l2 2 4-4",
  Security: "M7 11V8a5 5 0 0 1 10 0v3M6 11h12v10H6zM12 15v3",
};

// ---- main component -----------------------------------------------------------

export default function AdminPanel() {
  const [session, setSession] = useState<Session | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loginError, setLoginError] = useState("");
  const [state, setState] = useState<AdminState | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  // Square Terminal card (Operations): the pairing code Square just
  // issued (shown big until used) and the last device list pulled.
  const [squarePairCode, setSquarePairCode] = useState<string | null>(null);
  const [squareDevices, setSquareDevices] = useState<SquareDeviceRow[]>([]);
  const [squareCodes, setSquareCodes] = useState<SquareCodeRow[]>([]);
  const [section, setSection] = useState<Section>("Overview");

  // Panel section data (loaded lazily per section).
  const [overview, setOverview] = useState<OverviewData | null>(null);
  const [reports, setReports] = useState<ReportsData | null>(null);
  const [giftData, setGiftData] = useState<{ready:boolean;cards:any[];sold_cents:number;outstanding_cents:number;redeemed_cents:number}|null>(null);
  const [taxMonth, setTaxMonth] = useState("");
  const [chartView, setChartView] = useState<"daily" | "weekly" | "monthly">("daily");
  const [chartDay, setChartDay] = useState<string | null>(null);
  const [staffData, setStaffData] = useState<StaffData | null>(null);
  const [auditData, setAuditData] = useState<AuditData | null>(null);
  const [catalog, setCatalog] = useState<CatalogData | null>(null);
  const [security, setSecurity] = useState<SecurityData | null>(null);

  // Orders browser.
  const [orders, setOrders] = useState<PanelOrder[] | null>(null);
  const [oStatus, setOStatus] = useState("all");
  // Default view is PAID orders only (Sami's rule, 2026-12-04): the
  // everyday list stays clean like the kitchen board; the unpaid
  // records remain one filter-switch away ("All payments").
  const [oPayment, setOPayment] = useState("paid");
  const [oQuery, setOQuery] = useState("");
  const [oFrom, setOFrom] = useState("");
  const [oTo, setOTo] = useState("");
  const [selectedOrderId, setSelectedOrderId] = useState<number | null>(null);
  const orderDetailRef = useRef<HTMLElement | null>(null);

  // On phone-width screens the order detail card stacks BELOW the
  // whole order list, so tapping an order looked broken (Sami,
  // 2026-12-04: "just list, no detail of order"). Bring the detail
  // into view when an order is picked there; wide screens show it
  // side by side and need no scrolling.
  useEffect(() => {
    if (selectedOrderId == null) return;
    if (typeof window === "undefined" || window.innerWidth > 860) return;
    const t = setTimeout(() => {
      orderDetailRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 60);
    return () => clearTimeout(t);
  }, [selectedOrderId]);

  // Catalog editor.
  const [catalogTab, setCatalogTab] = useState<"items" | "categories">("items");
  const [dishSearch, setDishSearch] = useState("");
  const [selectedDishId, setSelectedDishId] = useState<string | null>(null);
  const [edName, setEdName] = useState("");
  const [edNumber, setEdNumber] = useState("");
  const [edCategory, setEdCategory] = useState("");
  const [edPrice, setEdPrice] = useState("");
  const [edDesc, setEdDesc] = useState("");
  const [edStation, setEdStation] = useState("main");
  const [edOptions, setEdOptions] = useState<EdOptionGroup[]>([]);
  const [renameValues, setRenameValues] = useState<Record<string, string>>({});

  // Operations forms (promotions / category / hours).
  const [promoTitle, setPromoTitle] = useState("");
  const [promoBody, setPromoBody] = useState("");
  const [promoItemId, setPromoItemId] = useState("");
  const [newCategory, setNewCategory] = useState("");
  const [hPickupMsOpen, setHPickupMsOpen] = useState("");
  const [hPickupMsClose, setHPickupMsClose] = useState("");
  const [hPickupSunOpen, setHPickupSunOpen] = useState("");
  const [hPickupSunClose, setHPickupSunClose] = useState("");
  const [hDeliveryMsOpen, setHDeliveryMsOpen] = useState("");
  const [hDeliveryMsClose, setHDeliveryMsClose] = useState("");
  const [hDeliverySunOpen, setHDeliverySunOpen] = useState("");
  const [hDeliverySunClose, setHDeliverySunClose] = useState("");

  // Delivery settings form (Stage 3 — DoorDash; provider switch;
  // House Delivery update: three independent ON/OFF switches +
  // the House radius tiers editor).
  const [dlMaxMiles, setDlMaxMiles] = useState("8");
  const [dlMinSubtotal, setDlMinSubtotal] = useState("0");
  const [dlMarkupFlat, setDlMarkupFlat] = useState("0");
  const [dlMarkupPercent, setDlMarkupPercent] = useState("0");
  const [dlShipdayFee, setDlShipdayFee] = useState("6.99");
  const [dlDoordashOn, setDlDoordashOn] = useState(true);
  const [dlShipdayOn, setDlShipdayOn] = useState(false);
  const [dlHouseOn, setDlHouseOn] = useState(false);
  const [dlTiers, setDlTiers] = useState<{ miles: string; fee: string }[]>([
    { miles: "1", fee: "3.99" },
    { miles: "2", fee: "5.99" },
    { miles: "3", fee: "7.99" },
  ]);

  useEffect(() => {
    if (!state?.delivery) return;
    setDlMaxMiles(String(state.delivery.max_miles));
    setDlMinSubtotal(String(state.delivery.min_subtotal_cents / 100));
    setDlMarkupFlat(String(state.delivery.markup_flat_cents / 100));
    setDlMarkupPercent(String(state.delivery.markup_percent));
    setDlShipdayFee(String((state.delivery.shipday_fee_cents ?? 699) / 100));
    // Switches: prefer the explicit fields; older payloads derive
    // them from the legacy single provider exactly like the server.
    const legacyShipday = state.delivery.provider === "shipday";
    setDlDoordashOn(state.delivery.doordash_enabled ?? !legacyShipday);
    setDlShipdayOn(state.delivery.shipday_enabled ?? legacyShipday);
    setDlHouseOn(state.delivery.house_enabled ?? false);
    if (state.delivery.house_tiers && state.delivery.house_tiers.length > 0) {
      setDlTiers(
        state.delivery.house_tiers.map((t) => ({
          miles: String(t.miles),
          fee: String(t.fee_cents / 100),
        }))
      );
    }
  }, [state]);

  // Service Fee + Free Delivery forms.
  const [sfEnabled, setSfEnabled] = useState(false);
  const [sfType, setSfType] = useState<"percent" | "flat">("percent");
  const [sfPercent, setSfPercent] = useState("0");
  const [sfFlat, setSfFlat] = useState("0");
  const [fdEnabled, setFdEnabled] = useState(false);
  const [fdThreshold, setFdThreshold] = useState("50");

  useEffect(() => {
    if (!state?.fees) return;
    setSfEnabled(state.fees.service_fee.enabled);
    setSfType(state.fees.service_fee.type);
    setSfPercent(String(state.fees.service_fee.percent));
    setSfFlat(String(state.fees.service_fee.flat_cents / 100));
    setFdEnabled(state.fees.free_delivery.enabled);
    setFdThreshold(String(state.fees.free_delivery.threshold_cents / 100));
  }, [state]);

  useEffect(() => {
    if (!state?.hours) return;
    setHPickupMsOpen(minutesToInputValue(state.hours.pickup_mon_sat.open));
    setHPickupMsClose(minutesToInputValue(state.hours.pickup_mon_sat.close));
    setHPickupSunOpen(minutesToInputValue(state.hours.pickup_sun.open));
    setHPickupSunClose(minutesToInputValue(state.hours.pickup_sun.close));
    setHDeliveryMsOpen(minutesToInputValue(state.hours.delivery_mon_sat.open));
    setHDeliveryMsClose(minutesToInputValue(state.hours.delivery_mon_sat.close));
    setHDeliverySunOpen(minutesToInputValue(state.hours.delivery_sun.open));
    setHDeliverySunClose(minutesToInputValue(state.hours.delivery_sun.close));
  }, [state]);

  useEffect(() => {
    const supabase = getBrowserClient();
    if (!supabase) {
      setAuthReady(true);
      return;
    }
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setAuthReady(true);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => sub.subscription.unsubscribe();
  }, []);

  const loadState = useCallback(async (token: string) => {
    const res = await fetch("/api/admin", {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) {
      const data = (await res.json()) as AdminState & { staff?: boolean };
      if (data.staff) setState(data);
    }
  }, []);

  useEffect(() => {
    if (session?.access_token) loadState(session.access_token);
    else setState(null);
  }, [session, loadState]);

  // ---- API helpers ----------------------------------------------------------

  const panelGet = useCallback(
    async <T,>(query: string): Promise<T | null> => {
      if (!session?.access_token) return null;
      const res = await fetch(`/api/admin/panel?${query}`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (!res.ok) return null;
      return (await res.json()) as T;
    },
    [session]
  );

  const loadOverview = useCallback(async () => {
    const data = await panelGet<OverviewData>("section=overview");
    if (data) setOverview(data);
  }, [panelGet]);

  const loadOrders = useCallback(async () => {
    const params = new URLSearchParams({ section: "orders" });
    if (oStatus !== "all") params.set("status", oStatus);
    if (oPayment !== "all") params.set("payment", oPayment);
    if (oQuery.trim()) params.set("q", oQuery.trim());
    if (oFrom) params.set("from", new Date(`${oFrom}T00:00:00`).toISOString());
    if (oTo) params.set("to", new Date(`${oTo}T23:59:59`).toISOString());
    const data = await panelGet<{ orders: PanelOrder[] }>(params.toString());
    if (data) setOrders(data.orders);
  }, [panelGet, oStatus, oPayment, oQuery, oFrom, oTo]);

  const loadCatalog = useCallback(async () => {
    const data = await panelGet<CatalogData>("section=catalog");
    if (data) setCatalog(data);
  }, [panelGet]);

  // Load a section's data the first time it is opened.
  useEffect(() => {
    if (!state) return;
    if (section === "Overview" && !overview) loadOverview();
    if (section === "Orders" && !orders) loadOrders();
    if (section === "Catalog" && !catalog) loadCatalog();
    if (section === "Reports" && !reports) {
      panelGet<ReportsData>("section=reports").then((d) => d && setReports(d));
    }
    if (section === "Gift Cards" && !giftData && session?.access_token) {
      fetch("/api/admin/gift-cards", { headers: { Authorization: `Bearer ${session.access_token}` } })
        .then((r) => r.json()).then((d) => setGiftData(d)).catch(() => {});
    }
    if (section === "Staff" && !staffData) {
      panelGet<StaffData>("section=staff").then((d) => d && setStaffData(d));
    }
    if (section === "Audit log" && !auditData) {
      panelGet<AuditData>("section=audit").then((d) => d && setAuditData(d));
    }
    if (section === "Security" && !security) {
      panelGet<SecurityData>("section=security").then((d) => d && setSecurity(d));
    }
  }, [section, state, overview, orders, catalog, reports, giftData, session, staffData, auditData, security, loadOverview, loadOrders, loadCatalog, panelGet]);

  async function login(e: React.FormEvent) {
    e.preventDefault();
    setLoginError("");
    const supabase = getBrowserClient();
    if (!supabase) return setLoginError("Supabase is not configured on this site yet.");
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) setLoginError("Login failed — check the email and password.");
  }

  /** POST to /api/admin (site state). Refreshes the admin state. */
  async function act(body: Record<string, unknown>, okText: string) {
    if (!session?.access_token) return;
    setBusy(true);
    setMsg("");
    try {
      const res = await fetch("/api/admin", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed");
      setState(data as AdminState);
      setMsg(okText);
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Something went wrong.");
    }
    setBusy(false);
  }

  /** POST to /api/admin/panel (panel actions). Throws on failure. */
  async function panelAct(body: Record<string, unknown>, okText: string) {
    if (!session?.access_token) return;
    setBusy(true);
    setMsg("");
    try {
      const res = await fetch("/api/admin/panel", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed");
      setMsg(okText);
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Something went wrong.");
      throw err;
    } finally {
      setBusy(false);
    }
  }

  /** POST to /api/admin/delivery-retry (DoorDash retry / status refresh). */
  async function deliveryAct(orderId: number, action: "retry" | "refresh", okText: string) {
    if (!session?.access_token) return;
    setBusy(true);
    setMsg("");
    try {
      const res = await fetch("/api/admin/delivery-retry", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ order_id: orderId, action }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed");
      setMsg(okText);
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Something went wrong.");
    }
    setBusy(false);
    await loadOrders();
  }

  /**
   * POST to /api/admin/square/* (Square Terminal card). Returns the
   * parsed body so the card can show the pairing code / device list;
   * refreshes the admin state afterwards (the saved device id is
   * part of it).
   */
  async function squareAct(path: string, okText: string) {
    if (!session?.access_token) return null;
    setBusy(true);
    setMsg("");
    try {
      const res = await fetch(path, {
        method: "POST",
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed");
      setMsg(okText);
      await loadState(session.access_token);
      return data as Record<string, unknown>;
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Something went wrong.");
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function uploadPhoto(itemId: string, file: File, okText = "Photo updated.") {
    if (!session?.access_token) return;
    setBusy(true);
    setMsg("");
    try {
      const form = new FormData();
      form.set("item_id", itemId);
      form.set("file", file);
      const res = await fetch("/api/admin", {
        method: "POST",
        headers: { Authorization: `Bearer ${session.access_token}` },
        body: form,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Upload failed");
      setState(data as AdminState);
      setMsg(okText);
      await loadCatalog();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : "Upload failed.");
    }
    setBusy(false);
  }

  async function signOut() {
    const supabase = getBrowserClient();
    await supabase?.auth.signOut();
  }

  // ---- derived ---------------------------------------------------------------

  const selectedOrder = useMemo(
    () => orders?.find((o) => o.id === selectedOrderId) ?? null,
    [orders, selectedOrderId]
  );

  const catalogUnavailable = useMemo(
    () => new Set(catalog?.unavailable ?? state?.unavailable ?? []),
    [catalog, state]
  );

  const selectedDish = useMemo(
    () =>
      selectedDishId && selectedDishId !== "new"
        ? (catalog?.items.find((i) => i.id === selectedDishId) ?? null)
        : null,
    [catalog, selectedDishId]
  );

  // Sync the editor form whenever the selection changes.
  useEffect(() => {
    if (selectedDishId === "new") {
      setEdName("");
      setEdNumber("");
      setEdCategory(catalog?.categories[0]?.name ?? "");
      setEdPrice("");
      setEdDesc("");
      setEdStation("main");
      setEdOptions([]);
    } else if (selectedDish) {
      setEdName(selectedDish.name);
      setEdNumber(selectedDish.number ?? "");
      setEdCategory(selectedDish.category);
      setEdPrice((selectedDish.price_cents / 100).toFixed(2));
      setEdDesc(selectedDish.description);
      setEdStation(selectedDish.station || "main");
      setEdOptions(
        (selectedDish.option_groups ?? []).map((g) => ({
          name: g.name,
          single: g.single === true,
          choices: g.choices.map((c) => ({
            name: c.name,
            price: (c.price_delta_cents / 100).toFixed(2),
            hide_price: c.hide_price === true,
          })),
        }))
      );
    }
  }, [selectedDishId, selectedDish, catalog]);

  // ---- catalog options editor helpers --------------------------------------
  const edChoiceTotal = edOptions.reduce((n, g) => n + g.choices.length, 0);

  function setEdGroup(gi: number, patch: Partial<EdOptionGroup>) {
    setEdOptions((prev) => prev.map((g, i) => (i === gi ? { ...g, ...patch } : g)));
  }

  function setEdChoice(gi: number, ci: number, patch: Partial<EdOptionChoice>) {
    setEdOptions((prev) =>
      prev.map((g, i) =>
        i === gi
          ? { ...g, choices: g.choices.map((c, j) => (j === ci ? { ...c, ...patch } : c)) }
          : g
      )
    );
  }

  const visibleDishes = useMemo(() => {
    const q = dishSearch.trim().toLowerCase();
    const items = catalog?.items ?? [];
    if (!q) return items;
    return items.filter(
      (i) =>
        i.name.toLowerCase().includes(q) ||
        i.category.toLowerCase().includes(q) ||
        (i.number ?? "").toLowerCase().includes(q)
    );
  }, [catalog, dishSearch]);

  // ---- gates -----------------------------------------------------------------

  if (!authReady) {
    return (
      <main className="ops-login">
        <p>Loading…</p>
      </main>
    );
  }

  if (!session) {
    return (
      <main className="ops-login">
        <div className="ops-login-card">
          <div className="ops-brand ops-brand-login">
            <strong>
              Madinah <span className="gold">Market</span>
            </strong>
            <small>Operations</small>
          </div>
          <p className="ops-muted">Staff sign in — same email and password as the kitchen screen.</p>
          <form onSubmit={login}>
            <div className="ops-field">
              <label htmlFor="ad-email">Email</label>
              <input
                id="ad-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="email"
              />
            </div>
            <div className="ops-field">
              <label htmlFor="ad-password">Password</label>
              <input
                id="ad-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
              />
            </div>
            {loginError && <div className="form-error">{loginError}</div>}
            <button type="submit" className="ops-btn primary ops-btn-block">
              Sign in
            </button>
          </form>
        </div>
      </main>
    );
  }

  if (!state) {
    return (
      <main className="ops-login">
        <p>Loading admin… (If this stays, this account is not staff.)</p>
      </main>
    );
  }

  // ---- section renderers -------------------------------------------------------

  // Sidebar badge: how many of today's orders are Accepted (paid and
  // still with the kitchen) — the one-tap flow's "needs attention".
  const newOrderCount = overview?.today.by_status["Accepted"] ?? 0;

  function renderOverview() {
    if (!overview) return <p className="ops-muted">Loading overview…</p>;
    const stat = (label: string, value: string, sub?: string) => (
      <div className="ops-stat" key={label}>
        <span className="ops-stat-label">{label}</span>
        <span className="ops-stat-value">{value}</span>
        {sub && <span className="ops-stat-sub">{sub}</span>}
      </div>
    );
    return (
      <>
        <div className="ops-stats">
          {stat("Orders today", String(overview.today.orders), overview.today.date)}
          {stat("Revenue today", formatCents(overview.today.revenue_cents), "paid orders")}
          {stat("Avg order today", formatCents(overview.today.avg_order_cents), "paid orders")}
          {stat("Orders all time", String(overview.totals.orders))}
          {stat("Revenue all time", formatCents(overview.totals.revenue_cents), "paid orders")}
          {stat("Avg order all time", formatCents(overview.totals.avg_order_cents), "paid orders")}
          {stat("Rewards members", String(overview.audience.rewards_members), "signed-up customers")}
          {stat("Members with points", String(overview.audience.members_with_points), "earned at least once")}
          {stat(
            "Website app installs",
            overview.audience.app_installs === null
              ? "—"
              : String(overview.audience.app_installs),
            overview.audience.app_installs === null
              ? "one-time setup pending"
              : "phones with the site app"
          )}
        </div>
        <section className="ops-card">
          <h3>Today by status</h3>
          <div className="ops-chip-row">
            {Object.keys(overview.today.by_status).length === 0 && (
              <span className="ops-muted">No orders yet today.</span>
            )}
            {Object.entries(overview.today.by_status).map(([status, count]) => (
              <span className="ops-chip" key={status}>
                {status}: <strong>{count}</strong>
              </span>
            ))}
          </div>
        </section>
        <section className="ops-card">
          <h3>Recent orders</h3>
          <div className="ops-table-wrap">
            <table className="ops-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Time</th>
                  <th>Customer</th>
                  <th>Type</th>
                  <th>Total</th>
                  <th>Payment</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {overview.recent.map((o) => (
                  <tr key={o.id}>
                    <td>{formatMonthlyOrderNumber(o)}</td>
                    <td>{fmtTime(o.created_at)}</td>
                    <td>{o.customer_name ?? "—"}</td>
                    <td>{o.fulfillment}</td>
                    <td className="num">{formatCents(o.total_cents)}</td>
                    <td>{o.payment_status}</td>
                    <td>{adminStatusLabel(o)}</td>
                  </tr>
                ))}
                {overview.recent.length === 0 && (
                  <tr>
                    <td colSpan={7} className="ops-muted">No orders in the last 48 hours.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </>
    );
  }

  function renderOrders() {
    return (
      <>
        <div className="ops-filters">
          <select value={oStatus} onChange={(e) => setOStatus(e.target.value)} aria-label="Order status">
            <option value="all">All statuses</option>
            <option value="accepted">Accepted</option>
            <option value="completed">Completed</option>
            <option value="cancelled">Cancelled</option>
          </select>
          <select value={oPayment} onChange={(e) => setOPayment(e.target.value)} aria-label="Payment status">
            <option value="all">All payments</option>
            {["unpaid", "paid", "test_paid"].map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
          <input
            type="date"
            value={oFrom}
            onChange={(e) => setOFrom(e.target.value)}
            aria-label="From date"
          />
          <input
            type="date"
            value={oTo}
            onChange={(e) => setOTo(e.target.value)}
            aria-label="To date"
          />
          <input
            type="search"
            placeholder="Search name, phone, order #…"
            value={oQuery}
            onChange={(e) => setOQuery(e.target.value)}
          />
          <button type="button" className="ops-btn primary" disabled={busy} onClick={() => loadOrders()}>
            Search
          </button>
        </div>
        <div className="ops-edit-layout">
          <section className="ops-card ops-list-card">
            <div className="ops-record-list">
              {(orders ?? []).map((o) => (
                <button
                  type="button"
                  key={o.id}
                  className="ops-record"
                  aria-pressed={selectedOrderId === o.id}
                  onClick={() => setSelectedOrderId(o.id)}
                >
                  <strong>
                    {formatMonthlyOrderNumber(o)} · {o.customer_name ?? "Guest"}
                  </strong>
                  <span>
                    {fmtTime(o.created_at)} ·{" "}
                    {o.fulfillment === "curbside" ? "🚗 curbside" : o.fulfillment} ·{" "}
                    {formatCents(o.total_cents)}
                  </span>
                  <span>
                    {o.payment_status} · {adminStatusLabel(o)} · {orderSourceLabel(o.source)}
                  </span>
                </button>
              ))}
              {orders && orders.length === 0 && (
                <p className="ops-muted" style={{ padding: "0.6rem" }}>No orders match.</p>
              )}
              {!orders && <p className="ops-muted" style={{ padding: "0.6rem" }}>Loading orders…</p>}
            </div>
          </section>
          <section className="ops-card" ref={orderDetailRef} style={{ scrollMarginTop: "84px" }}>
            {!selectedOrder && <p className="ops-muted">Pick an order to see its details.</p>}
            {selectedOrder && (
              <div className="ops-editor">
                <h2>
                  Order {formatMonthlyOrderNumber(selectedOrder)}
                  <span className="ops-chip">{adminStatusLabel(selectedOrder)}</span>
                  <span className="ops-chip">{selectedOrder.payment_status}</span>
                  <span className="ops-chip">{orderSourceLabel(selectedOrder.source)}</span>
                </h2>
                <div className="ops-detail-grid">
                  <span>Placed</span>
                  <strong>{fmtTime(selectedOrder.created_at)}</strong>
                  <span>Customer</span>
                  <strong>{selectedOrder.customer_name ?? "—"}</strong>
                  <span>Phone</span>
                  <strong>{selectedOrder.customer_phone ?? "—"}</strong>
                  <span>Text updates</span>
                  <strong>
                    {selectedOrder.sms_consent === true
                      ? "Agreed — texts allowed"
                      : "Not agreed — no texts sent"}
                  </strong>
                  <span>Source</span>
                  <strong>{orderSourceLabel(selectedOrder.source)}</strong>
                  <span>Fulfillment</span>
                  <strong>
                    {selectedOrder.fulfillment === "curbside"
                      ? "🚗 Curbside"
                      : selectedOrder.fulfillment}
                  </strong>
                  {selectedOrder.fulfillment === "delivery" && (
                    <>
                      <span>Address</span>
                      <strong>{selectedOrder.delivery_address ?? "—"}</strong>
                    </>
                  )}
                  {selectedOrder.fulfillment === "curbside" && (
                    <>
                      <span>Car</span>
                      <strong>🚗 {selectedOrder.car_description ?? "—"}</strong>
                      <span>Customer arrived</span>
                      <strong>
                        {selectedOrder.customer_here_at
                          ? fmtTime(selectedOrder.customer_here_at)
                          : "Not yet"}
                      </strong>
                    </>
                  )}
                  {selectedOrder.note?.trim() && (
                    <>
                      <span>Note</span>
                      <strong>📝 {selectedOrder.note}</strong>
                    </>
                  )}
                  {selectedOrder.scheduled_for && (
                    <>
                      <span>Pickup at</span>
                      <strong>{fmtTime(selectedOrder.scheduled_for)}</strong>
                    </>
                  )}
                  {selectedOrder.shipday_status && (
                    <>
                      <span>Shipday status</span>
                      <strong>{selectedOrder.shipday_status}</strong>
                    </>
                  )}
                </div>
                {selectedOrder.fulfillment === "delivery" && (
                  <>
                    <h3>
                      Delivery —{" "}
                      {selectedOrder.delivery_provider === "shipday"
                        ? "Shipday"
                        : selectedOrder.delivery_provider === "house"
                          ? "House Delivery (our driver)"
                          : "DoorDash Drive"}{" "}
                      {selectedOrder.delivery_provider !== "shipday" &&
                        selectedOrder.delivery_quote?.provider_mode === "mock" && (
                          <span className="ops-chip">MOCK — simulated, not real DoorDash</span>
                        )}
                      {selectedOrder.delivery_provider !== "shipday" &&
                        selectedOrder.delivery_quote?.provider_mode === "live" && (
                          <span className="ops-chip">LIVE</span>
                        )}
                    </h3>
                    {selectedOrder.delivery_provider === "house" &&
                      selectedOrder.driver_token && (
                        <div
                          style={{
                            display: "flex",
                            gap: "1rem",
                            alignItems: "center",
                            margin: "0.5rem 0",
                          }}
                        >
                          <QrCode
                            text={`${typeof window !== "undefined" ? window.location.origin : ""}/d/${selectedOrder.driver_token}`}
                            size={110}
                          />
                          <div>
                            <div>
                              <strong>Driver page:</strong>{" "}
                              <a
                                href={`/d/${selectedOrder.driver_token}`}
                                target="_blank"
                                rel="noreferrer"
                              >
                                open the driver page
                              </a>
                            </div>
                            <p className="ops-muted">
                              This QR is printed on the ticket. The driver scans
                              it for Google Maps directions and the customer
                              details — no typing.
                            </p>
                          </div>
                        </div>
                      )}
                    <div className="ops-detail-grid">
                      <span>Provider</span>
                      <strong>
                        {selectedOrder.delivery_provider === "shipday"
                          ? "Shipday"
                          : selectedOrder.delivery_provider === "house"
                            ? "House Delivery"
                            : selectedOrder.delivery_provider === "doordash"
                              ? "DoorDash Drive"
                              : "Not dispatched yet"}
                        {selectedOrder.delivery_provider !== "shipday" &&
                        selectedOrder.delivery_quote
                          ? ` (${selectedOrder.delivery_quote.provider_mode})`
                          : ""}
                      </strong>
                      {selectedOrder.delivery_provider === "shipday" ? (
                        <>
                          <span>Shipday order ID</span>
                          <strong className="ops-mono">
                            {selectedOrder.shipday_order_id ?? "—"}
                          </strong>
                        </>
                      ) : (
                        <>
                          <span>Delivery ID</span>
                          <strong className="ops-mono">
                            {selectedOrder.delivery_external_id ?? "—"}
                          </strong>
                        </>
                      )}
                      <span>Delivery status</span>
                      <strong>
                        {selectedOrder.delivery_status
                          ? `${deliveryStatusLabel(selectedOrder.delivery_status)} (${selectedOrder.delivery_status})`
                          : "—"}
                      </strong>
                      <span>
                        {selectedOrder.delivery_provider === "shipday"
                          ? "Delivery fee (flat)"
                          : selectedOrder.delivery_provider === "house"
                            ? "House fee (distance tier)"
                            : "DoorDash fee"}
                      </span>
                      <strong>
                        {formatCents(
                          selectedOrder.delivery_quote?.fee_cents ??
                            selectedOrder.delivery_fee_cents
                        )}
                      </strong>
                      {(selectedOrder.delivery_markup_cents ?? 0) > 0 && (
                        <>
                          <span>Extra delivery fee (markup)</span>
                          <strong>
                            {formatCents(selectedOrder.delivery_markup_cents ?? 0)}
                          </strong>
                        </>
                      )}
                      {selectedOrder.free_delivery && (
                        <>
                          <span>Free delivery promotion</span>
                          <strong>
                            Applied — customer paid $0.00 for delivery; restaurant
                            absorbed{" "}
                            {formatCents(
                              (selectedOrder.delivery_quote?.fee_cents ??
                                selectedOrder.delivery_fee_cents) +
                                (selectedOrder.delivery_markup_cents ?? 0)
                            )}
                          </strong>
                        </>
                      )}
                      {selectedOrder.delivery_quote && (
                        <>
                          <span>Quote expires</span>
                          <strong>{fmtTime(selectedOrder.delivery_quote.expires_at)}</strong>
                        </>
                      )}
                      {selectedOrder.delivery_status_at && (
                        <>
                          <span>Status updated</span>
                          <strong>{fmtTime(selectedOrder.delivery_status_at)}</strong>
                        </>
                      )}
                      {selectedOrder.delivery_error && (
                        <>
                          <span>Delivery error</span>
                          <strong className="ops-status-off">
                            {selectedOrder.delivery_error}
                          </strong>
                        </>
                      )}
                    </div>
                    {selectedOrder.delivery_tracking_url &&
                      selectedOrder.delivery_status !== "delivered" && (
                        <div className="ops-btn-row">
                          <a
                            className="ops-btn primary"
                            href={selectedOrder.delivery_tracking_url}
                            target="_blank"
                            rel="noreferrer"
                            style={{ textDecoration: "none" }}
                          >
                            🗺️ Track driver live (DoorDash map)
                          </a>
                        </div>
                      )}
                    {selectedOrder.delivery_provider === "house" &&
                      selectedOrder.driver_lat != null &&
                      selectedOrder.driver_lng != null && (
                        <div style={{ margin: "0.5rem 0" }}>
                          <iframe
                            key={selectedOrder.driver_loc_at ?? "loc"}
                            title="Driver live location"
                            src={`https://www.openstreetmap.org/export/embed.html?bbox=${(selectedOrder.driver_lng ?? 0) - 0.012}%2C${(selectedOrder.driver_lat ?? 0) - 0.012}%2C${(selectedOrder.driver_lng ?? 0) + 0.012}%2C${(selectedOrder.driver_lat ?? 0) + 0.012}&layer=mapnik&marker=${selectedOrder.driver_lat}%2C${selectedOrder.driver_lng}`}
                            style={{
                              width: "100%",
                              height: 220,
                              border: "1px solid #ccc",
                              borderRadius: 12,
                            }}
                            loading="lazy"
                          />
                          <div style={{ fontSize: "0.9rem" }}>
                            🛵 Driver live location
                            {selectedOrder.driver_loc_at
                              ? ` · updated ${fmtTime(selectedOrder.driver_loc_at)}`
                              : ""}{" "}
                            ·{" "}
                            <a
                              href={`https://www.google.com/maps?q=${selectedOrder.driver_lat},${selectedOrder.driver_lng}`}
                              target="_blank"
                              rel="noreferrer"
                            >
                              Open in Google Maps
                            </a>
                          </div>
                        </div>
                      )}
                    {(
                      <div className="ops-btn-row">
                        {(selectedOrder.payment_status === "paid" ||
                          selectedOrder.payment_status === "test_paid") &&
                          selectedOrder.delivery_status !== "delivered" &&
                          (selectedOrder.delivery_provider === "shipday"
                            ? !selectedOrder.shipday_order_id
                            : !selectedOrder.delivery_external_id ||
                              selectedOrder.delivery_status === "pending") && (
                            <button
                              type="button"
                              className="ops-btn primary"
                              disabled={busy}
                              onClick={() =>
                                deliveryAct(
                                  selectedOrder.id,
                                  "retry",
                                  `Delivery for order ${formatMonthlyOrderNumber(selectedOrder)} dispatched to ${selectedOrder.delivery_provider === "shipday" ? "Shipday" : selectedOrder.delivery_provider === "house" ? "our driver" : "DoorDash"}.`
                                )
                              }
                            >
                              Retry delivery dispatch
                            </button>
                          )}
                        {selectedOrder.delivery_provider !== "shipday" &&
                          selectedOrder.delivery_external_id && (
                          <button
                            type="button"
                            className="ops-btn"
                            disabled={busy}
                            onClick={() =>
                              deliveryAct(
                                selectedOrder.id,
                                "refresh",
                                `Delivery status for order ${formatMonthlyOrderNumber(selectedOrder)} refreshed.`
                              )
                            }
                          >
                            Refresh delivery status
                          </button>
                        )}
                      </div>
                    )}
                  </>
                )}
                <h3>Fresh KDS</h3>
                <div className="ops-detail-grid">
                  <span>Status</span>
                  <strong>
                    {selectedOrder.freshkds_status === "sent"
                      ? `Sent${
                          selectedOrder.freshkds_sent_at
                            ? ` — ${fmtTime(selectedOrder.freshkds_sent_at)}`
                            : ""
                        }`
                      : selectedOrder.freshkds_status === "failed"
                        ? "Failed"
                        : selectedOrder.freshkds_status === "off"
                          ? "Off — KDS switch is OFF"
                          : "Not sent — Fresh KDS not configured"}
                  </strong>
                  {selectedOrder.freshkds_error && (
                    <>
                      <span>Fresh KDS error</span>
                      <strong className="ops-status-off">
                        {selectedOrder.freshkds_error}
                      </strong>
                    </>
                  )}
                </div>
                <h3>Items</h3>
                <div>
                  {(selectedOrder.items_json ?? []).map((line, i) => {
                    // Complete detail (Sami, 2026-12-30): menu number
                    // + what the dish includes, then options/note.
                    const detail = orderLineDetail(line, state?.menu.items ?? []);
                    return (
                    <div className="cart-line-wrap" key={i}>
                      <div className="cart-line">
                        <span>{detail.title}</span>
                        <span className="num">{formatCents(line.line_total_cents)}</span>
                      </div>
                      {detail.included && (
                        <div className="line-options">
                          <span>{detail.included}</span>
                        </div>
                      )}
                      {(line.options ?? []).map((opt, j) => (
                        <div className="line-options" key={j}>
                          <span>
                            + {displayDrinkLabel(opt.name)}
                            {opt.price_delta_cents > 0
                              ? ` (${formatCents(opt.price_delta_cents)})`
                              : ""}
                          </span>
                        </div>
                      ))}
                      {line.instructions && (
                        <div className="line-options">
                          <span>“{line.instructions}”</span>
                        </div>
                      )}
                    </div>
                    );
                  })}
                </div>
                <div className="breakdown">
                  <div className="row">
                    <span>Subtotal</span>
                    <span className="num">{formatCents(selectedOrder.subtotal_cents)}</span>
                  </div>
                  {selectedOrder.discount_cents > 0 && (
                    <div className="row">
                      <span>
                        Loyalty discount
                        {selectedOrder.points_redeemed > 0
                          ? ` (${selectedOrder.points_redeemed} pts)`
                          : ""}
                      </span>
                      <span className="num">−{formatCents(selectedOrder.discount_cents)}</span>
                    </div>
                  )}
                  {(selectedOrder.service_fee_cents ?? 0) > 0 && (
                    <div className="row">
                      <span>Service fee</span>
                      <span className="num">
                        {formatCents(selectedOrder.service_fee_cents ?? 0)}
                      </span>
                    </div>
                  )}
                  <div className="row">
                    <span>Tax</span>
                    <span className="num">{formatCents(selectedOrder.tax_cents)}</span>
                  </div>
                  {selectedOrder.free_delivery ? (
                    <div className="row">
                      <span>Delivery fee — FREE (promotion)</span>
                      <span className="num">{formatCents(0)}</span>
                    </div>
                  ) : (
                    <>
                      {selectedOrder.delivery_fee_cents > 0 && (
                        <div className="row">
                          <span>
                            {selectedOrder.fulfillment === "delivery"
                              ? "Delivery fee (DoorDash)"
                              : "Delivery fee"}
                          </span>
                          <span className="num">{formatCents(selectedOrder.delivery_fee_cents)}</span>
                        </div>
                      )}
                      {(selectedOrder.delivery_markup_cents ?? 0) > 0 && (
                        <div className="row">
                          <span>Extra delivery fee (markup)</span>
                          <span className="num">
                            {formatCents(selectedOrder.delivery_markup_cents ?? 0)}
                          </span>
                        </div>
                      )}
                    </>
                  )}
                  {selectedOrder.tip_cents > 0 && (
                    <div className="row">
                      <span>Tip</span>
                      <span className="num">{formatCents(selectedOrder.tip_cents)}</span>
                    </div>
                  )}
                  <div className="row grand">
                    <span>Total</span>
                    <span className="num">{formatCents(selectedOrder.total_cents)}</span>
                  </div>
                </div>
                <div className="ops-btn-row">
                  {/* One-tap flow: no status step buttons here. The
                      order completes from the kitchen screen's one
                      tap; this panel can only cancel (with the usual
                      points reversal). */}
                  {selectedOrder.kitchen_status !== "cancelled" &&
                    selectedOrder.kitchen_status !== "completed" && (
                      <button
                        type="button"
                        className="ops-btn danger"
                        disabled={busy}
                        onClick={async () => {
                          if (!window.confirm(`Cancel order ${formatMonthlyOrderNumber(selectedOrder)}?`)) return;
                          await panelAct(
                            { action: "set_order_status", order_id: selectedOrder.id, status: "cancelled" },
                            `Order ${formatMonthlyOrderNumber(selectedOrder)} cancelled.`
                          ).catch(() => {});
                          await loadOrders();
                        }}
                      >
                        Cancel order
                      </button>
                    )}
                </div>
              </div>
            )}
          </section>
        </div>
      </>
    );
  }

  function renderCatalog() {
    if (!catalog) return <p className="ops-muted">Loading catalog…</p>;
    const isNew = selectedDishId === "new";
    const soldOut = selectedDish ? catalogUnavailable.has(selectedDish.id) : false;
    const photo = selectedDish
      ? (catalog.photos[selectedDish.id] ?? selectedDish.image)
      : null;
    return (
      <>
        <div className="ops-tabs">
          <button
            type="button"
            className={catalogTab === "items" ? "active" : ""}
            onClick={() => setCatalogTab("items")}
          >
            Items
          </button>
          <button
            type="button"
            className={catalogTab === "categories" ? "active" : ""}
            onClick={() => setCatalogTab("categories")}
          >
            Categories
          </button>
        </div>
        {!catalog.from_db && (
          <div className="fee-msg err">
            The menu is currently served from the built-in list (database menu tables are
            empty). Run supabase/admin-schema.sql in Supabase to seed the database menu —
            edits here need it.
          </div>
        )}
        {catalogTab === "categories" && (
          <section className="ops-card">
            <h3>Categories</h3>
            {catalog.categories.map((cat) => (
              <div className="ops-cat-row" key={cat.name}>
                <strong>{cat.name}</strong>
                <span className="ops-muted">{cat.dish_count} dishes</span>
                <input
                  value={renameValues[cat.name] ?? cat.name}
                  onChange={(e) =>
                    setRenameValues((prev) => ({ ...prev, [cat.name]: e.target.value }))
                  }
                  aria-label={`Rename ${cat.name}`}
                />
                <button
                  type="button"
                  className="ops-btn"
                  disabled={
                    busy ||
                    !(renameValues[cat.name] ?? cat.name).trim() ||
                    (renameValues[cat.name] ?? cat.name).trim() === cat.name
                  }
                  onClick={async () => {
                    const to = (renameValues[cat.name] ?? cat.name).trim();
                    await panelAct(
                      { action: "rename_category", from: cat.name, to },
                      `Category renamed to ${to}.`
                    ).catch(() => {});
                    await loadCatalog();
                    if (session?.access_token) loadState(session.access_token);
                  }}
                >
                  Rename
                </button>
              </div>
            ))}
            <div className="ops-field" style={{ marginTop: "1rem" }}>
              <label htmlFor="cat-new">Add a category</label>
              <div className="ops-inline">
                <input
                  id="cat-new"
                  value={newCategory}
                  onChange={(e) => setNewCategory(e.target.value)}
                  placeholder="e.g. Breakfast"
                />
                <button
                  type="button"
                  className="ops-btn primary"
                  disabled={busy || !newCategory.trim()}
                  onClick={async () => {
                    await act({ action: "add_category", name: newCategory }, "Category added.");
                    setNewCategory("");
                    await loadCatalog();
                  }}
                >
                  Add
                </button>
              </div>
            </div>
          </section>
        )}
        {catalogTab === "items" && (
          <div className="ops-edit-layout">
            <section className="ops-card ops-list-card">
              <div className="ops-list-head">
                <h3>Dishes</h3>
                <button
                  type="button"
                  className="ops-btn"
                  onClick={() => setSelectedDishId("new")}
                >
                  Add
                </button>
              </div>
              <input
                className="ops-search"
                type="search"
                placeholder="Find a record…"
                value={dishSearch}
                onChange={(e) => setDishSearch(e.target.value)}
              />
              <div className="ops-record-list">
                {visibleDishes.map((item) => (
                  <button
                    type="button"
                    key={item.id}
                    className="ops-record"
                    aria-pressed={selectedDishId === item.id}
                    onClick={() => setSelectedDishId(item.id)}
                  >
                    <strong>
                      {item.number ? `${item.number} ` : ""}
                      {item.name}
                    </strong>
                    <span>
                      {formatCents(item.price_cents)} ·{" "}
                      {catalogUnavailable.has(item.id) ? "Sold out" : "Available"}
                    </span>
                  </button>
                ))}
                {visibleDishes.length === 0 && (
                  <p className="ops-muted" style={{ padding: "0.6rem" }}>No dishes match.</p>
                )}
              </div>
            </section>
            <section className="ops-card">
              {!selectedDishId && <p className="ops-muted">Pick a dish to edit it, or tap Add.</p>}
              {selectedDishId && (
                <div className="ops-editor">
                  <h2>{isNew ? "New dish" : edName || selectedDish?.name}</h2>
                  <div className="ops-field">
                    <label htmlFor="ed-name">Dish name</label>
                    <input id="ed-name" value={edName} onChange={(e) => setEdName(e.target.value)} />
                  </div>
                  <div className="ops-field">
                    <label htmlFor="ed-number">Menu number</label>
                    <input
                      id="ed-number"
                      value={edNumber}
                      onChange={(e) => setEdNumber(e.target.value)}
                      placeholder="#17"
                    />
                  </div>
                  <div className="ops-field">
                    <label htmlFor="ed-cat">Category</label>
                    <select id="ed-cat" value={edCategory} onChange={(e) => setEdCategory(e.target.value)}>
                      <option value="">Choose…</option>
                      {catalog.categories.map((c) => (
                        <option key={c.name} value={c.name}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="ops-field">
                    <label htmlFor="ed-price">Price ($)</label>
                    <input
                      id="ed-price"
                      type="number"
                      min="0.01"
                      step="0.01"
                      value={edPrice}
                      onChange={(e) => setEdPrice(e.target.value)}
                      placeholder="11.99"
                    />
                  </div>
                  <div className="ops-field">
                    <label htmlFor="ed-station">Kitchen station</label>
                    <input
                      id="ed-station"
                      value={edStation}
                      onChange={(e) => setEdStation(e.target.value)}
                      placeholder="main"
                    />
                  </div>
                  <div className="ops-field">
                    <label htmlFor="ed-desc">Description</label>
                    <textarea
                      id="ed-desc"
                      rows={3}
                      value={edDesc}
                      onChange={(e) => setEdDesc(e.target.value)}
                    />
                  </div>
                  {isNew && (
                    <p className="ops-muted">
                      Options (extras) can be added once the dish is saved — reopen it
                      here to edit them.
                    </p>
                  )}
                  {selectedDish && (
                    <div className="ops-field">
                      <label>Options (extras)</label>
                      <p className="ops-muted">
                        The choices customers see in this dish's popup. Prices are in
                        dollars; changes apply to the website as soon as you tap Save
                        changes below.
                      </p>
                      {edOptions.length === 0 && (
                        <p className="ops-muted">No options yet — add a group.</p>
                      )}
                      {edOptions.map((g, gi) => (
                        <div className="ops-opt-group" key={gi}>
                          <div className="ops-inline">
                            <input
                              className="opt-group-name"
                              value={g.name}
                              onChange={(e) => setEdGroup(gi, { name: e.target.value })}
                              placeholder="Group name — e.g. Extras"
                              aria-label="Option group name"
                            />
                            <button
                              type="button"
                              className="ops-btn danger"
                              disabled={busy}
                              onClick={() => {
                                if (
                                  !window.confirm(
                                    `Delete the "${g.name || "unnamed"}" option group and all its choices?`
                                  )
                                )
                                  return;
                                setEdOptions((prev) => prev.filter((_, i) => i !== gi));
                              }}
                            >
                              Delete group
                            </button>
                          </div>
                          <label className="ops-opt-check">
                            <input
                              type="checkbox"
                              checked={g.single}
                              onChange={(e) => setEdGroup(gi, { single: e.target.checked })}
                            />
                            Pick one only (the customer chooses a single choice in this group)
                          </label>
                          {g.choices.map((c, ci) => (
                            <div className="ops-opt-choice" key={ci}>
                              <input
                                className="opt-choice-name"
                                value={c.name}
                                onChange={(e) => setEdChoice(gi, ci, { name: e.target.value })}
                                placeholder="Choice name"
                                aria-label="Choice name"
                              />
                              <input
                                className="opt-choice-price"
                                type="number"
                                min="0"
                                step="0.01"
                                value={c.price}
                                onChange={(e) => setEdChoice(gi, ci, { price: e.target.value })}
                                placeholder="0.00"
                                aria-label="Choice price in dollars"
                              />
                              <label className="ops-opt-check">
                                <input
                                  type="checkbox"
                                  checked={c.hide_price}
                                  onChange={(e) =>
                                    setEdChoice(gi, ci, { hide_price: e.target.checked })
                                  }
                                />
                                Hide price
                              </label>
                              <button
                                type="button"
                                className="ops-btn danger"
                                disabled={busy}
                                aria-label={`Delete choice ${c.name || ci + 1}`}
                                onClick={() => {
                                  if (
                                    !window.confirm(
                                      `Delete the choice "${c.name || "unnamed"}"?`
                                    )
                                  )
                                    return;
                                  setEdOptions((prev) =>
                                    prev.map((grp, i) =>
                                      i === gi
                                        ? {
                                            ...grp,
                                            choices: grp.choices.filter((_, j) => j !== ci),
                                          }
                                        : grp
                                    )
                                  );
                                }}
                              >
                                ✕
                              </button>
                            </div>
                          ))}
                          <div>
                            <button
                              type="button"
                              className="ops-btn"
                              disabled={busy || edChoiceTotal >= 30}
                              onClick={() =>
                                setEdOptions((prev) =>
                                  prev.map((grp, i) =>
                                    i === gi
                                      ? {
                                          ...grp,
                                          choices: [
                                            ...grp.choices,
                                            { name: "", price: "0.00", hide_price: false },
                                          ],
                                        }
                                      : grp
                                  )
                                )
                              }
                            >
                              Add choice
                            </button>
                          </div>
                        </div>
                      ))}
                      <div>
                        <button
                          type="button"
                          className="ops-btn"
                          disabled={busy || edOptions.length >= 10}
                          onClick={() =>
                            setEdOptions((prev) => [
                              ...prev,
                              {
                                name: "",
                                single: false,
                                choices: [{ name: "", price: "0.00", hide_price: false }],
                              },
                            ])
                          }
                        >
                          Add group
                        </button>
                      </div>
                    </div>
                  )}
                  {selectedDish && (
                    <>
                      <div className="ops-field">
                        <label>Availability</label>
                        <div className="ops-inline">
                          <span className={soldOut ? "ops-status-off" : "ops-status-on"}>
                            {soldOut ? "Sold out" : "Available"}
                          </span>
                          <button
                            type="button"
                            className="ops-btn"
                            disabled={busy}
                            onClick={async () => {
                              await act(
                                {
                                  action: "set_availability",
                                  item_id: selectedDish.id,
                                  available: soldOut,
                                },
                                soldOut
                                  ? `${selectedDish.name} is available again.`
                                  : `${selectedDish.name} marked sold out.`
                              );
                              await loadCatalog();
                            }}
                          >
                            {soldOut ? "Make available" : "Mark sold out"}
                          </button>
                        </div>
                      </div>
                      <div className="ops-field">
                        <label>Dish photograph</label>
                        {photo && (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={photo} alt="" className="ops-dish-photo" />
                        )}
                        <input type="text" readOnly value={photo ?? ""} aria-label="Photo URL" />
                        <label className="ops-upload">
                          Upload a new photo
                          <input
                            type="file"
                            accept="image/jpeg,image/png,image/webp"
                            hidden
                            disabled={busy}
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              if (f) uploadPhoto(selectedDish.id, f);
                              e.target.value = "";
                            }}
                          />
                        </label>
                      </div>
                    </>
                  )}
                  <div className="ops-btn-row">
                    <button
                      type="button"
                      className="ops-btn primary"
                      disabled={busy || !edName.trim() || !edCategory || !edPrice}
                      onClick={async () => {
                        const price_cents = Math.round(Number(edPrice) * 100);
                        if (isNew) {
                          await act(
                            {
                              action: "add_item",
                              name: edName,
                              description: edDesc,
                              price_cents,
                              category: edCategory,
                              number: edNumber,
                              station: edStation || "main",
                            },
                            "Dish added to the menu."
                          );
                          setSelectedDishId(null);
                        } else if (selectedDish) {
                          await panelAct(
                            {
                              action: "update_item",
                              id: selectedDish.id,
                              name: edName,
                              number: edNumber,
                              category: edCategory,
                              price_cents,
                              description: edDesc,
                              station: edStation || "main",
                              // Options editor payload (dollars; the server
                              // validates and converts to cents). An emptied
                              // price field becomes NaN -> null in JSON, which
                              // the server rejects with a clear message.
                              option_groups: edOptions.map((g) => ({
                                name: g.name,
                                ...(g.single ? { single: true } : {}),
                                choices: g.choices.map((c) => ({
                                  name: c.name,
                                  price: c.price.trim() === "" ? NaN : Number(c.price),
                                  ...(c.hide_price ? { hide_price: true } : {}),
                                })),
                              })),
                            },
                            `${edName} saved.`
                          ).catch(() => {});
                        }
                        await loadCatalog();
                        if (session?.access_token) loadState(session.access_token);
                      }}
                    >
                      {isNew ? "Add dish" : "Save changes"}
                    </button>
                    {selectedDish && (
                      <button
                        type="button"
                        className="ops-btn danger"
                        disabled={busy}
                        onClick={async () => {
                          if (
                            !window.confirm(
                              `Delete ${selectedDish.name} from the menu? This cannot be undone.`
                            )
                          )
                            return;
                          await panelAct(
                            { action: "delete_item", id: selectedDish.id },
                            `${selectedDish.name} deleted.`
                          ).catch(() => {});
                          setSelectedDishId(null);
                          await loadCatalog();
                          if (session?.access_token) loadState(session.access_token);
                        }}
                      >
                        Delete dish
                      </button>
                    )}
                  </div>
                </div>
              )}
            </section>
          </div>
        )}
      </>
    );
  }

  function renderOperations() {
    if (!state) return null;
    const switchRow = (
      label: string,
      key: "ordering_enabled" | "pickup_enabled" | "delivery_enabled" | "curbside_enabled"
    ) => {
      const on = state.settings[key];
      return (
        <div className="cart-line" key={key}>
          <span>
            {label}: <strong>{on ? "ON" : "OFF"}</strong>
          </span>
          <button
            type="button"
            className="ops-btn"
            disabled={busy}
            onClick={() =>
              act({ action: "set_setting", key, value: !on }, `${label} is now ${!on ? "ON" : "OFF"}.`)
            }
          >
            Turn {on ? "OFF" : "ON"}
          </button>
        </div>
      );
    };
    const hoursRow = (
      label: string,
      openVal: string,
      setOpen: (v: string) => void,
      closeVal: string,
      setClose: (v: string) => void
    ) => (
      <div className="ops-field">
        <label>{label}</label>
        <div className="ops-inline">
          <input type="time" value={openVal} onChange={(e) => setOpen(e.target.value)} />
          <span>to</span>
          <input type="time" value={closeVal} onChange={(e) => setClose(e.target.value)} />
        </div>
      </div>
    );
    const printer = state.printer;
    const square = state.square;
    const heroPhotoCustom = state.photos[HERO_PHOTO_ID];
    const heroVideo = state.photos[HERO_VIDEO_ID];
    const heroFallbackDish = state.menu.items.find((i) => i.id === "sultani-kabob");
    const heroPhotoShown =
      heroPhotoCustom ??
      (heroFallbackDish
        ? (state.photos[heroFallbackDish.id] ?? heroFallbackDish.image)
        : undefined);
    return (
      <>
        <section className="ops-card">
          <h3>Ordering switches</h3>
          {switchRow("Online ordering (whole system)", "ordering_enabled")}
          {switchRow("Pickup", "pickup_enabled")}
          {switchRow("Curbside pickup", "curbside_enabled")}
          {switchRow("Delivery", "delivery_enabled")}
          <p className="ops-muted">
            Changes apply to the website immediately. Turning the whole system OFF lets
            customers browse the menu but not order.
          </p>
        </section>
        <section className="ops-card">
          <h3>Opening hours</h3>
          {hoursRow("Pickup — Monday to Saturday", hPickupMsOpen, setHPickupMsOpen, hPickupMsClose, setHPickupMsClose)}
          {hoursRow("Pickup — Sunday", hPickupSunOpen, setHPickupSunOpen, hPickupSunClose, setHPickupSunClose)}
          {hoursRow("Delivery — Monday to Saturday", hDeliveryMsOpen, setHDeliveryMsOpen, hDeliveryMsClose, setHDeliveryMsClose)}
          {hoursRow("Delivery — Sunday", hDeliverySunOpen, setHDeliverySunOpen, hDeliverySunClose, setHDeliverySunClose)}
          <button
            type="button"
            className="ops-btn primary"
            disabled={busy}
            onClick={() =>
              act(
                {
                  action: "set_hours",
                  hours: {
                    hours_pickup_mon_sat_open: hPickupMsOpen,
                    hours_pickup_mon_sat_close: hPickupMsClose,
                    hours_pickup_sun_open: hPickupSunOpen,
                    hours_pickup_sun_close: hPickupSunClose,
                    hours_delivery_mon_sat_open: hDeliveryMsOpen,
                    hours_delivery_mon_sat_close: hDeliveryMsClose,
                    hours_delivery_sun_open: hDeliverySunOpen,
                    hours_delivery_sun_close: hDeliverySunClose,
                  },
                },
                "Hours saved — the website now uses the new hours."
              )
            }
          >
            Save hours
          </button>
          <p className="ops-muted">
            Denver time. The hours shown on the website and the “pickup for later” choices
            follow these times.
          </p>
        </section>
        <section className="ops-card">
          <h3>Service fee</h3>
          <div className="ops-field">
            <label>
              <input
                type="checkbox"
                checked={sfEnabled}
                onChange={(e) => setSfEnabled(e.target.checked)}
              />{" "}
              Charge a service fee on every order (pickup and delivery)
            </label>
          </div>
          <div className="ops-field">
            <label>Fee type</label>
            <div className="ops-btn-row">
              <button
                type="button"
                className={`ops-btn${sfType === "percent" ? " primary" : ""}`}
                onClick={() => setSfType("percent")}
              >
                Percent of food subtotal
              </button>
              <button
                type="button"
                className={`ops-btn${sfType === "flat" ? " primary" : ""}`}
                onClick={() => setSfType("flat")}
              >
                Flat $ per order
              </button>
            </div>
          </div>
          {sfType === "percent" ? (
            <div className="ops-field">
              <label htmlFor="sf-percent">Service fee — % of the food subtotal</label>
              <input
                id="sf-percent"
                type="number"
                min="0"
                max="100"
                step="0.5"
                value={sfPercent}
                onChange={(e) => setSfPercent(e.target.value)}
              />
            </div>
          ) : (
            <div className="ops-field">
              <label htmlFor="sf-flat">Service fee — flat $ per order</label>
              <input
                id="sf-flat"
                type="number"
                min="0"
                step="0.25"
                value={sfFlat}
                onChange={(e) => setSfFlat(e.target.value)}
              />
            </div>
          )}
          <button
            type="button"
            className="ops-btn primary"
            disabled={busy}
            onClick={() =>
              act(
                {
                  action: "set_service_fee",
                  enabled: sfEnabled,
                  type: sfType,
                  percent: Math.min(100, Math.max(0, Number(sfPercent) || 0)),
                  flat_cents: Math.max(0, Math.round(Number(sfFlat) * 100) || 0),
                },
                "Service fee settings saved — new orders now use them."
              )
            }
          >
            Save service fee
          </button>
          <p className="ops-muted">
            The service fee appears as its own “Service fee” line next to the tax in
            every total. It is not taxed, and the Free Delivery promotion never
            removes it. It applies to new orders only.
          </p>
        </section>
        <section className="ops-card">
          <h3>Delivery</h3>
          <p className="ops-muted">
            Turn each delivery service ON or OFF. When more than one is ON, an
            order uses the first that can serve the address:{" "}
            <strong>House Delivery → DoorDash Drive → Shipday</strong>. If all
            three are OFF, delivery disappears from checkout (pickup and
            curbside stay). Applies to NEW orders only.
          </p>
          <div className="cart-line">
            <span>
              🏠 <strong>House Delivery</strong> (our own driver):{" "}
              <strong>{dlHouseOn ? "ON" : "OFF"}</strong>
            </span>
            <button
              type="button"
              className="ops-btn"
              disabled={busy}
              onClick={() => setDlHouseOn((v) => !v)}
            >
              Turn {dlHouseOn ? "OFF" : "ON"}
            </button>
          </div>
          <div className="cart-line">
            <span>
              <strong>DoorDash Drive</strong>:{" "}
              <strong>{dlDoordashOn ? "ON" : "OFF"}</strong>
            </span>
            <button
              type="button"
              className="ops-btn"
              disabled={busy}
              onClick={() => setDlDoordashOn((v) => !v)}
            >
              Turn {dlDoordashOn ? "OFF" : "ON"}
            </button>
          </div>
          <div className="cart-line">
            <span>
              <strong>Shipday</strong>: <strong>{dlShipdayOn ? "ON" : "OFF"}</strong>
            </span>
            <button
              type="button"
              className="ops-btn"
              disabled={busy}
              onClick={() => setDlShipdayOn((v) => !v)}
            >
              Turn {dlShipdayOn ? "OFF" : "ON"}
            </button>
          </div>
          {dlHouseOn && (
            <div className="ops-field">
              <label>House Delivery prices — by distance (straight line from the restaurant)</label>
              {dlTiers.map((tier, i) => (
                <div
                  key={i}
                  style={{ display: "flex", gap: "0.5rem", alignItems: "center", marginBottom: "0.4rem" }}
                >
                  <span>Up to</span>
                  <input
                    type="number"
                    min="0.5"
                    step="0.5"
                    value={tier.miles}
                    aria-label="Tier miles"
                    onChange={(e) =>
                      setDlTiers((rows) =>
                        rows.map((r, j) => (j === i ? { ...r, miles: e.target.value } : r))
                      )
                    }
                    style={{ width: "5.5rem" }}
                  />
                  <span>miles → $</span>
                  <input
                    type="number"
                    min="0"
                    step="0.25"
                    value={tier.fee}
                    aria-label="Tier fee in dollars"
                    onChange={(e) =>
                      setDlTiers((rows) =>
                        rows.map((r, j) => (j === i ? { ...r, fee: e.target.value } : r))
                      )
                    }
                    style={{ width: "6.5rem" }}
                  />
                  <button
                    type="button"
                    className="ops-btn"
                    disabled={busy || dlTiers.length <= 1}
                    onClick={() => setDlTiers((rows) => rows.filter((_, j) => j !== i))}
                  >
                    Remove
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="ops-btn"
                disabled={busy}
                onClick={() =>
                  setDlTiers((rows) => [
                    ...rows,
                    {
                      miles: String((Number(rows[rows.length - 1]?.miles) || 0) + 1),
                      fee: rows[rows.length - 1]?.fee ?? "5.99",
                    },
                  ])
                }
              >
                + Add a distance row
              </button>
              <p className="ops-muted">
                Beyond the largest distance, House Delivery is not offered —
                the order falls through to DoorDash or Shipday if they are ON.
                House orders print a driver QR code on the ticket (directions +
                customer details). DoorDash and Shipday tickets never have a QR.
              </p>
            </div>
          )}
          <div className="ops-field">
            <label>Shipday delivery fee (charged to the customer)</label>
            <p className="ops-muted">
              Automatic — priced by distance at the DoorDash Drive rate:
              $9.75 up to 5 miles, + $0.75 per extra mile, up to 10 miles
              (set 2026-12-02 to mirror DoorDash's fees exactly; 10
              miles is the range of Shipday's third-party drivers). There
              is no flat fee anymore; the old flat-fee value stays
              stored in settings but is no longer used for pricing.
            </p>
          </div>
          <div className="ops-field">
            <label htmlFor="dl-max-miles">Delivery radius (miles, max 15 — DoorDash only)</label>
            <input
              id="dl-max-miles"
              type="number"
              min="1"
              max="15"
              step="0.5"
              value={dlMaxMiles}
              onChange={(e) => setDlMaxMiles(e.target.value)}
            />
          </div>
          <div className="ops-field">
            <label htmlFor="dl-min-subtotal">Minimum food subtotal for delivery ($, 0 = off — DoorDash only)</label>
            <input
              id="dl-min-subtotal"
              type="number"
              min="0"
              step="1"
              value={dlMinSubtotal}
              onChange={(e) => setDlMinSubtotal(e.target.value)}
            />
          </div>
          <div className="ops-field">
            <label htmlFor="dl-markup-flat">Extra service fee — flat ($, 0 = off)</label>
            <input
              id="dl-markup-flat"
              type="number"
              min="0"
              step="0.25"
              value={dlMarkupFlat}
              onChange={(e) => setDlMarkupFlat(e.target.value)}
            />
          </div>
          <div className="ops-field">
            <label htmlFor="dl-markup-percent">Extra service fee — % of the DoorDash fee (0 = off)</label>
            <input
              id="dl-markup-percent"
              type="number"
              min="0"
              max="100"
              step="1"
              value={dlMarkupPercent}
              onChange={(e) => setDlMarkupPercent(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="ops-btn primary"
            disabled={busy}
            onClick={() =>
              act(
                {
                  action: "set_delivery_settings",
                  max_miles: Number(dlMaxMiles),
                  min_subtotal_cents: Math.max(0, Math.round(Number(dlMinSubtotal) * 100) || 0),
                  markup_flat_cents: Math.max(0, Math.round(Number(dlMarkupFlat) * 100) || 0),
                  markup_percent: Math.min(100, Math.max(0, Number(dlMarkupPercent) || 0)),
                  shipday_delivery_fee_cents: Math.max(
                    0,
                    Math.round(Number(dlShipdayFee) * 100) || 0
                  ),
                  doordash_enabled: dlDoordashOn,
                  shipday_enabled: dlShipdayOn,
                  house_enabled: dlHouseOn,
                  house_tiers: dlTiers
                    .map((t) => ({
                      miles: Number(t.miles),
                      fee_cents: Math.max(0, Math.round(Number(t.fee) * 100) || 0),
                    }))
                    .filter((t) => Number.isFinite(t.miles) && t.miles > 0),
                },
                "Delivery settings saved — new orders now use them."
              )
            }
          >
            Save delivery settings
          </button>
          <p className="ops-muted">
            DoorDash: the customer sees ONE “Delivery fee” line — the DoorDash
            fee plus the extra fee combined; the split stays visible in each
            order's details here in the panel. Shipday: the customer pays the
            automatic distance fee above (the Free Delivery promotion can
            still make
            it $0), and Shipday bills the restaurant per delivery on its own
            account. House Delivery: the customer pays the tier price for the
            address distance, and your own driver delivers — the ticket prints
            a QR code with the directions and customer details. Test orders are
            never sent to Shipday for real. Orders already placed keep the
            provider and fee they were charged with.
          </p>
        </section>
        <section className="ops-card">
          <h3>Kitchen printer</h3>
          <div className="cart-line">
            <span>
              Print order tickets:{" "}
              <strong>{printer?.enabled === false ? "OFF" : "ON"}</strong>
            </span>
            <button
              type="button"
              className="ops-btn"
              disabled={busy}
              onClick={() =>
                act(
                  { action: "printer_set_enabled", enabled: printer?.enabled === false },
                  printer?.enabled === false
                    ? "Printing is ON — new paid orders will print again."
                    : "Printing is OFF — order tickets will not print until you turn this back on."
                )
              }
            >
              Turn {printer?.enabled === false ? "ON" : "OFF"}
            </button>
          </div>
          {printer?.enabled === false ? (
            <p className="printer-error">
              Printing is OFF — paid orders will not print. Test print below still
              works, and orders still appear on the kitchen page and Fresh KDS.
            </p>
          ) : null}
          {!printer || !printer.paired ? (
            <>
              <p className="ops-muted">
                Paid orders can print by themselves — no browser page left open — through
                the small <strong>print bridge</strong> program on the kitchen computer.
                The bridge finds the printers there and reports them here, where you pick
                the ticket printer.
              </p>
              <p className="ops-muted">
                One-time setup: install the bridge on the kitchen computer (see its
                README), then generate a pairing code here and type it into the bridge.
              </p>
              {printer?.pairing_code ? (
                <div className="ops-field">
                  <label>Pairing code — type this into the bridge (expires{" "}
                    {printer.pairing_expires_at
                      ? new Date(printer.pairing_expires_at).toLocaleTimeString()
                      : ""}
                    )</label>
                  <div className="printer-code">{printer.pairing_code}</div>
                </div>
              ) : null}
              <button
                type="button"
                className="ops-btn primary"
                disabled={busy}
                onClick={() =>
                  act(
                    { action: "printer_generate_code" },
                    "Pairing code generated — type it into the bridge on the kitchen computer."
                  )
                }
              >
                {printer?.pairing_code ? "Generate a new code" : "Generate pairing code"}
              </button>
            </>
          ) : (
            <>
              <div className="cart-line">
                <span>
                  <span
                    className={`printer-dot${printer.connected ? " on" : " off"}`}
                  />{" "}
                  {printer.connected ? (
                    <>
                      Connected — {printer.computer_name ?? "kitchen computer"}
                    </>
                  ) : (
                    <>Not connected{printer.computer_name ? ` — ${printer.computer_name}` : ""}</>
                  )}
                </span>
                <button
                  type="button"
                  className="ops-btn"
                  disabled={busy}
                  onClick={() => {
                    if (session?.access_token) loadState(session.access_token);
                  }}
                >
                  Refresh status
                </button>
              </div>
              <p className="ops-muted">
                {printer.last_seen_at
                  ? `Last seen ${new Date(printer.last_seen_at).toLocaleString()}. The bridge prints each paid order once, by itself.`
                  : "The bridge has not checked in yet."}
              </p>
              {printer.pairing_code ? (
                <div className="ops-field">
                  <label>Pairing code in progress (expires{" "}
                    {printer.pairing_expires_at
                      ? new Date(printer.pairing_expires_at).toLocaleTimeString()
                      : ""}
                    )</label>
                  <div className="printer-code">{printer.pairing_code}</div>
                </div>
              ) : null}
              <div className="ops-field">
                <label>Ticket printer</label>
                {printer.printers.length === 0 ? (
                  <p className="ops-muted">
                    No printers reported yet. Make sure the bridge is running on the
                    kitchen computer, then press “Search again”.
                  </p>
                ) : (
                  printer.printers.map((p) => (
                    <label key={p.name} className="printer-row">
                      <input
                        type="radio"
                        name="ticket-printer"
                        checked={printer.selected_printer === p.name}
                        disabled={busy}
                        onChange={() =>
                          act(
                            { action: "printer_select", printer: p.name },
                            `Ticket printer set to ${p.name}.`
                          )
                        }
                      />{" "}
                      {p.name}
                      {p.is_default ? " (default)" : ""}{" "}
                      <span className="ops-muted">{p.status}</span>
                    </label>
                  ))
                )}
              </div>
              <div className="ops-field">
                <label>Copies of each ticket</label>
                <div className="ops-btn-row">
                  {[1, 2, 3].map((n) => (
                    <button
                      key={n}
                      type="button"
                      className={`ops-btn${printer.copies === n ? " primary" : ""}`}
                      disabled={busy}
                      onClick={() =>
                        act(
                          { action: "printer_set_copies", copies: n },
                          `Tickets will print ${n} ${n === 1 ? "copy" : "copies"}.`
                        )
                      }
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>
              <div className="ops-btn-row">
                <button
                  type="button"
                  className="ops-btn"
                  disabled={busy}
                  onClick={() =>
                    act(
                      { action: "printer_rescan" },
                      "The bridge will search for printers again on its next check-in."
                    )
                  }
                >
                  Search again
                </button>
                <button
                  type="button"
                  className="ops-btn primary"
                  disabled={busy || !printer.connected || printer.test_pending}
                  onClick={() =>
                    act(
                      { action: "printer_test_print" },
                      "Test ticket queued — it prints within a few seconds."
                    )
                  }
                >
                  Test print
                </button>
                <button
                  type="button"
                  className="ops-btn"
                  disabled={busy}
                  onClick={() => {
                    if (
                      !window.confirm(
                        "Disconnect the print bridge? It will stop printing until it is paired again with a new code."
                      )
                    )
                      return;
                    act(
                      { action: "printer_revoke" },
                      "Print bridge disconnected — pair it again with a new code when ready."
                    );
                  }}
                >
                  Revoke / re-pair
                </button>
              </div>
              {!printer.connected ? (
                <p className="ops-muted">
                  Test print needs the bridge connected — start the bridge program on the
                  kitchen computer first.
                </p>
              ) : null}
              {printer.test_pending ? (
                <p className="ops-muted">
                  A test ticket is queued — the bridge prints it on its next check-in
                  (a few seconds).
                </p>
              ) : null}
              {printer.parked_count > 0 ? (
                <p className="ops-muted">
                  {printer.parked_count} order ticket{printer.parked_count === 1 ? "" : "s"}{" "}
                  failed 3 times and stopped retrying — check the printer (paper, power,
                  cable), then use Test print. New orders still print.
                </p>
              ) : null}
              {printer.last_error ? (
                <p className="printer-error">Last bridge error: {printer.last_error}</p>
              ) : null}
              <p className="ops-muted">
                The kitchen page and Fresh KDS keep working as before — if the bridge is
                off, orders still appear there and nothing is lost.
              </p>
            </>
          )}
        </section>
        <section className="ops-card">
          <h3>Square Terminal</h3>
          <div className="cart-line">
            <span>
              Kiosk card payments:{" "}
              <strong>{square?.configured ? "ON — card only" : "Not set up"}</strong>
            </span>
          </div>
          <div className="cart-line">
            <span>
              Access token (in Vercel):{" "}
              <strong>{square?.token_set ? "Set ✓" : "Missing"}</strong>
            </span>
          </div>
          <div className="cart-line">
            <span>
              Location (in Vercel):{" "}
              <strong>{square?.location_set ? "Set ✓" : "Missing"}</strong>
            </span>
          </div>
          <div className="cart-line">
            <span>
              Environment:{" "}
              <strong>{square?.environment ?? "sandbox"}</strong>
            </span>
          </div>
          <div className="cart-line">
            <span>
              Paired Terminal:{" "}
              <strong>{square?.device_id ?? "Not paired"}</strong>
            </span>
          </div>
          {squarePairCode ? (
            <div className="ops-field">
              <p>
                Pairing code — on the Terminal:{" "}
                <strong>Settings → Device code</strong> → enter this code:
              </p>
              <p style={{ fontSize: 40, fontWeight: 800, letterSpacing: 4 }}>
                {squarePairCode}
              </p>
              <p className="ops-muted">
                Then tap “Refresh devices” below — the Terminal appears and
                its id is saved here.
              </p>
            </div>
          ) : null}
          <div
            style={{
              display: "flex",
              gap: "0.5rem",
              flexWrap: "wrap",
              margin: "0.6rem 0",
            }}
          >
            <button
              type="button"
              className="ops-btn"
              disabled={busy}
              onClick={async () => {
                const data = await squareAct(
                  "/api/admin/square/pair",
                  "Pairing code created — enter it on the Terminal."
                );
                if (data && typeof data.code === "string") {
                  setSquarePairCode(data.code);
                }
              }}
            >
              Create pairing code
            </button>
            <button
              type="button"
              className="ops-btn"
              disabled={busy}
              onClick={async () => {
                const data = await squareAct(
                  "/api/admin/square/devices",
                  "Square devices refreshed."
                );
                if (data && Array.isArray(data.devices)) {
                  setSquareDevices(data.devices as SquareDeviceRow[]);
                }
                if (data && Array.isArray(data.device_codes)) {
                  setSquareCodes(data.device_codes as SquareCodeRow[]);
                }
              }}
            >
              Refresh devices
            </button>
          </div>
          {squareDevices.length > 0 ? (
            <div className="ops-field">
              {squareDevices.map((d) => (
                <p key={d.id} className="ops-muted">
                  {d.name ?? "Square device"} — {d.product_type ?? "?"} —{" "}
                  {d.status ?? "?"} — {d.id}
                </p>
              ))}
            </div>
          ) : null}
          {squareCodes.length > 0 ? (
            <div className="ops-field">
              {squareCodes.map((c) => (
                <p key={c.id} className="ops-muted">
                  code {c.code ?? "?"} — {c.status ?? "?"} —{" "}
                  {c.device_id ?? "not used by a Terminal yet"}
                </p>
              ))}
            </div>
          ) : null}
          <p className="ops-muted">
            Once a Terminal is paired, the kiosk takes <strong>card payment
            only</strong> — the customer pays on the Terminal and the order
            reaches the kitchen only after the payment goes through. Until
            then the kiosk keeps its pay-at-the-counter flow. The access
            token and location id are added in Vercel (SQUARE_ACCESS_TOKEN,
            SQUARE_LOCATION_ID) — never here.
          </p>
        </section>
        <section className="ops-card">
          <h3>Fresh KDS screen</h3>
          <div className="cart-line">
            <span>
              Send website orders to Fresh KDS:{" "}
              <strong>{state.freshkds_enabled === false ? "OFF" : "ON"}</strong>
            </span>
            <button
              type="button"
              className="ops-btn"
              disabled={busy}
              onClick={() =>
                act(
                  {
                    action: "freshkds_set_enabled",
                    enabled: state.freshkds_enabled === false,
                  },
                  state.freshkds_enabled === false
                    ? "Fresh KDS is ON — new paid website orders will appear on the screens."
                    : "Fresh KDS is OFF — new paid website orders will not be sent to the screens."
                )
              }
            >
              Turn {state.freshkds_enabled === false ? "ON" : "OFF"}
            </button>
          </div>
          {state.freshkds_enabled === false ? (
            <p className="printer-error">
              KDS switch is OFF — new paid website orders are not sent to the Fresh
              KDS screens (each order shows “Off — KDS switch is OFF” in its details).
            </p>
          ) : null}
          <p className="ops-muted">
            This switch controls <strong>website orders only</strong>. Orders from
            Square / the kiosk reach the Fresh screens through Square itself and are
            not affected. Orders paid while OFF are not sent later — turning it back
            ON affects new orders only.
          </p>
        </section>
        <section className="ops-card">
          <h3>Free delivery promotion</h3>
          <div className="ops-field">
            <label>
              <input
                type="checkbox"
                checked={fdEnabled}
                onChange={(e) => setFdEnabled(e.target.checked)}
              />{" "}
              Offer free delivery on bigger delivery orders
            </label>
          </div>
          <div className="ops-field">
            <label htmlFor="fd-threshold">Free delivery when the food total reaches ($)</label>
            <input
              id="fd-threshold"
              type="number"
              min="0"
              step="1"
              value={fdThreshold}
              onChange={(e) => setFdThreshold(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="ops-btn primary"
            disabled={busy}
            onClick={() =>
              act(
                {
                  action: "set_free_delivery",
                  enabled: fdEnabled,
                  threshold_cents: Math.max(0, Math.round(Number(fdThreshold) * 100) || 0),
                },
                "Free delivery promotion saved — new orders now use it."
              )
            }
          >
            Save free delivery
          </button>
          <p className="ops-muted">
            Delivery orders at or above this food total pay $0 for delivery — the
            checkout shows “FREE”. The courier is still dispatched and the
            restaurant absorbs the DoorDash fee; each order's details here show
            the absorbed amount. The service fee (if on) is still charged.
            Pickup orders are not affected.
          </p>
        </section>
        <section className="ops-card">
          <h3>Homepage hero</h3>
          <div className="ops-field">
            <label>Hero photo</label>
            {heroPhotoShown && (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={heroPhotoShown} alt="" className="ops-dish-photo" />
            )}
            <p className="ops-muted">
              {heroPhotoCustom
                ? "The homepage is showing your custom hero photo."
                : "No custom hero photo yet — the homepage is using the Sultani Kabob photo. Uploading one here does not change the Sultani dish photo."}
            </p>
            <div className="ops-btn-row">
              <label className="ops-upload">
                Upload hero photo
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/gif"
                  hidden
                  disabled={busy}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) uploadPhoto(HERO_PHOTO_ID, f, "Hero photo updated.");
                    e.target.value = "";
                  }}
                />
              </label>
              {heroPhotoCustom && (
                <button
                  type="button"
                  className="ops-btn"
                  disabled={busy}
                  onClick={() =>
                    act(
                      { action: "photo_delete", item_id: HERO_PHOTO_ID },
                      "Hero photo removed — the homepage uses the Sultani Kabob photo again."
                    )
                  }
                >
                  Remove hero photo
                </button>
              )}
            </div>
          </div>
          <div className="ops-field">
            <label>Hero video (optional)</label>
            {heroVideo && (
              <video
                src={heroVideo}
                className="ops-dish-photo"
                autoPlay
                muted
                loop
                playsInline
              />
            )}
            <p className="ops-muted">
              {heroVideo
                ? "A hero video is set — on the homepage it plays instead of the photo, with the hero photo as its poster."
                : "No hero video. If you upload one, it plays on the homepage instead of the photo, with the hero photo as its poster."}{" "}
              The video plays muted on a loop. Keep it short — under about 15
              seconds / 10 MB (MP4 or WebM, max 15 MB).
            </p>
            <div className="ops-btn-row">
              <label className="ops-upload">
                Upload hero video
                <input
                  type="file"
                  accept="video/mp4,video/webm"
                  hidden
                  disabled={busy}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) uploadPhoto(HERO_VIDEO_ID, f, "Hero video updated.");
                    e.target.value = "";
                  }}
                />
              </label>
              {heroVideo && (
                <button
                  type="button"
                  className="ops-btn"
                  disabled={busy}
                  onClick={() =>
                    act(
                      { action: "photo_delete", item_id: HERO_VIDEO_ID },
                      "Hero video removed — the homepage shows the hero photo again."
                    )
                  }
                >
                  Remove hero video
                </button>
              )}
            </div>
          </div>
        </section>
        <section className="ops-card">
          <h3>Homepage promotions</h3>
          <div className="ops-field">
            <label htmlFor="pr-title">Title</label>
            <input
              id="pr-title"
              value={promoTitle}
              onChange={(e) => setPromoTitle(e.target.value)}
              placeholder="e.g. This week's special"
            />
          </div>
          <div className="ops-field">
            <label htmlFor="pr-body">Text</label>
            <input
              id="pr-body"
              value={promoBody}
              onChange={(e) => setPromoBody(e.target.value)}
              placeholder="e.g. Free drink with any kabob platter!"
            />
          </div>
          <div className="ops-field">
            <label htmlFor="pr-item">Featured dish (optional — its photo shows in the box)</label>
            <select id="pr-item" value={promoItemId} onChange={(e) => setPromoItemId(e.target.value)}>
              <option value="">No dish — text only</option>
              {state.menu.items.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · {formatCents(item.price_cents)}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            className="ops-btn primary"
            disabled={busy || !promoTitle.trim()}
            onClick={async () => {
              await act(
                {
                  action: "promo_create",
                  title: promoTitle,
                  body: promoBody,
                  item_id: promoItemId || undefined,
                },
                "Promotion added — it is live on the homepage."
              );
              setPromoTitle("");
              setPromoBody("");
              setPromoItemId("");
            }}
          >
            Add promotion
          </button>
          {state.promotions.map((p) => (
            <div className="cart-line" key={p.id}>
              <span>
                {p.active ? "🟢" : "⚪"} <strong>{p.title}</strong>
                {p.body ? ` — ${p.body}` : ""}
                {p.item_id
                  ? ` · ${state.menu.items.find((i) => i.id === p.item_id)?.name ?? p.item_id}`
                  : ""}
              </span>
              <span className="ops-btn-row">
                <button
                  type="button"
                  className="ops-btn"
                  disabled={busy}
                  onClick={() =>
                    act(
                      { action: "promo_set_active", id: p.id, active: !p.active },
                      p.active ? "Promotion hidden." : "Promotion is live."
                    )
                  }
                >
                  {p.active ? "Hide" : "Show"}
                </button>
                <button
                  type="button"
                  className="ops-btn danger"
                  disabled={busy}
                  onClick={() => act({ action: "promo_delete", id: p.id }, "Promotion deleted.")}
                >
                  Delete
                </button>
              </span>
            </div>
          ))}
          {state.promotions.length === 0 && (
            <p className="ops-muted">No promotions yet — the homepage box stays hidden.</p>
          )}
        </section>
      </>
    );
  }

  function monthLabel(month: string): string {
    const [y, m] = month.split("-").map(Number);
    if (!y || !m) return month;
    return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-US", {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    });
  }

  function downloadTaxCsv(r: MonthlyTaxReport) {
    const dollars = (c: number) => (c / 100).toFixed(2);
    const esc = (v: string | number) => {
      const s = String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines: (string | number)[][] = [
      ["Madinah Market — Monthly tax report", monthLabel(r.month)],
      ["Scope", "Website/app/kiosk paid orders only (not Clover/DoorDash/Grubhub/Uber Eats)"],
      [],
      ["Summary", "Amount"],
      ["Orders", r.orders],
      ["Food sales", dollars(r.food_sales_cents)],
      ["Discounts", dollars(-r.discount_cents)],
      ["Taxable sales", dollars(r.taxable_cents)],
      ["Tax collected (8%)", dollars(r.tax_cents)],
      ["Delivery fees collected", dollars(r.delivery_fee_cents)],
      ["Service fees", dollars(r.service_fee_cents)],
      ["Tips", dollars(r.tip_cents)],
      ["Total collected", dollars(r.total_cents)],
      ["Average order", dollars(r.avg_order_cents)],
      ["Pickup/curbside orders", r.pickup_orders],
      ["Pickup/curbside revenue", dollars(r.pickup_revenue_cents)],
      ["Delivery orders", r.delivery_orders],
      ["Delivery revenue", dollars(r.delivery_revenue_cents)],
      ...(r.by_source ?? [])
        .filter((s) => s.orders > 0)
        .flatMap((s) => [
          [`From ${s.label} orders`, s.orders],
          [`From ${s.label} revenue`, dollars(s.revenue_cents)],
        ]),
      [],
      ["Daily breakdown"],
      ["Date", "Orders", "Food sales", "Discounts", "Taxable sales", "Tax collected", "Delivery fees", "Service fees", "Tips", "Total collected"],
      ...r.days.map((d) => [
        d.date,
        d.orders,
        dollars(d.food_sales_cents),
        dollars(-d.discount_cents),
        dollars(d.taxable_cents),
        dollars(d.tax_cents),
        dollars(d.delivery_fee_cents),
        dollars(d.service_fee_cents),
        dollars(d.tip_cents),
        dollars(d.total_cents),
      ]),
    ];
    const csv = lines.map((row) => row.map(esc).join(",")).join("\n");
    const url = URL.createObjectURL(
      new Blob([csv], { type: "text/csv;charset=utf-8" })
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = `madinah-tax-report-${r.month}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  // Sales charts (Admin → Reports) — Daily / Weekly / Monthly views
  // over the same paid-orders data as the tax report, Denver days.
  // Plain SVG/CSS, no chart library.
  function renderSalesCharts() {
    const monthly = reports?.monthly ?? [];
    const selected =
      monthly.find((m) => m.month === taxMonth) ?? monthly[0] ?? null;
    if (!selected) return null;
    const compact = (cents: number) =>
      cents >= 100000
        ? `$${(cents / 100000).toFixed(cents >= 1000000 ? 0 : 1)}K`
        : `$${Math.round(cents / 100)}`;
    // ---- Daily series: every day of the selected month ----
    const [year, monthNum] = selected.month.split("-").map(Number);
    const daysInMonth = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
    const byDate = new Map(selected.days.map((d) => [d.date, d]));
    const daily = Array.from({ length: daysInMonth }, (_, i) => {
      const date = `${selected.month}-${String(i + 1).padStart(2, "0")}`;
      const d = byDate.get(date);
      return { day: i + 1, date, orders: d?.orders ?? 0, total_cents: d?.total_cents ?? 0 };
    });
    // Current month: stop the line at today (Denver) — future days are
    // not zero sales, and a flat zero tail makes the chart unreadable.
    const denverToday = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Denver",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    const lastDay =
      selected.month === denverToday.slice(0, 7)
        ? Math.min(daysInMonth, Number(denverToday.slice(8, 10)))
        : selected.month > denverToday.slice(0, 7)
          ? 1
          : daysInMonth;
    const chartDaily = daily.slice(0, lastDay);
    const maxDaily = Math.max(1, ...chartDaily.map((d) => d.total_cents));
    const bestDay = chartDaily.reduce((a, b) => (b.total_cents > a.total_cents ? b : a), chartDaily[0]);
    const fmtDate = (iso: string) => {
      const [yy, mm, dd] = iso.split("-");
      return `${mm}/${dd}/${yy.slice(2)}`;
    };
    // Selected day readout above the chart: tap/hover a bar to
    // change it; default is the latest day (today in current month).
    const selectedDay =
      chartDaily.find((d) => d.date === chartDay) ?? chartDaily[chartDaily.length - 1];
    // Day of week, Sunday first (Square-style), selected month.
    const dowNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const dowFull = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const dow = dowNames.map((name, i) => ({ name, full: dowFull[i], orders: 0, total_cents: 0, days: 0 }));
    // Month totals per weekday, over elapsed days only (Denver dates
    // from the report; weekday of a calendar date has no TZ offset).
    for (const d of chartDaily) {
      const wd = new Date(`${d.date}T00:00:00Z`).getUTCDay();
      dow[wd].orders += d.orders;
      dow[wd].total_cents += d.total_cents;
      dow[wd].days += 1;
    }
    const maxDow = Math.max(1, ...dow.map((d) => d.total_cents));
    // ---- Weekly series: Sun–Sat weeks across all months, last 12 ----
    const weekMap = new Map<string, { start: string; orders: number; total_cents: number }>();
    for (const m of monthly) {
      for (const d of m.days) {
        const dt = new Date(`${d.date}T00:00:00Z`);
        dt.setUTCDate(dt.getUTCDate() - dt.getUTCDay());
        const start = dt.toISOString().slice(0, 10);
        const cur = weekMap.get(start) ?? { start, orders: 0, total_cents: 0 };
        cur.orders += d.orders;
        cur.total_cents += d.total_cents;
        weekMap.set(start, cur);
      }
    }
    const weekly = [...weekMap.values()]
      .sort((a, b) => a.start.localeCompare(b.start))
      .slice(-12)
      .map((w) => {
        const [, wm, wd] = w.start.split("-").map(Number);
        return { ...w, label: `${wm}/${wd}` };
      });
    const maxWeekly = Math.max(1, ...weekly.map((w) => w.total_cents));
    const weeklyTotal = weekly.reduce((s, w) => s + w.total_cents, 0);
    const weeklyOrders = weekly.reduce((s, w) => s + w.orders, 0);
    const bestWeek = weekly.reduce(
      (a, b) => (b.total_cents > a.total_cents ? b : a),
      weekly[0] ?? { start: "", label: "—", orders: 0, total_cents: 0 }
    );
    // ---- Monthly series: every month with paid orders, oldest first ----
    const monthlySeries = [...monthly].reverse();
    const maxMonthly = Math.max(1, ...monthlySeries.map((m) => m.total_cents));
    const allTotal = monthlySeries.reduce((s, m) => s + m.total_cents, 0);
    const allOrders = monthlySeries.reduce((s, m) => s + m.orders, 0);
    const bestMonth = monthlySeries.reduce(
      (a, b) => (b.total_cents > a.total_cents ? b : a),
      monthlySeries[0]
    );
    const sources = (selected.by_source ?? []).filter((s) => s.orders > 0);
    const maxSource = Math.max(1, ...sources.map((s) => s.revenue_cents));
    const summary =
      chartView === "daily"
        ? [
            { label: "Gross sales", value: formatCents(selected.total_cents), sub: `${selected.orders} orders` },
            { label: "Average order", value: formatCents(selected.avg_order_cents), sub: "paid orders only" },
            {
              label: "Best day",
              value: formatCents(bestDay.total_cents),
              sub: `${monthLabel(selected.month).split(" ")[0]} ${bestDay.day} · ${bestDay.orders} orders`,
            },
          ]
        : chartView === "weekly"
          ? [
              { label: "Gross sales", value: formatCents(weeklyTotal), sub: `${weeklyOrders} orders · ${weekly.length} weeks` },
              {
                label: "Average / week",
                value: formatCents(weekly.length ? Math.round(weeklyTotal / weekly.length) : 0),
                sub: "Sun–Sat weeks",
              },
              { label: "Best week", value: formatCents(bestWeek.total_cents), sub: `week of ${bestWeek.label} · ${bestWeek.orders} orders` },
            ]
          : [
              { label: "Gross sales", value: formatCents(allTotal), sub: `${allOrders} orders · ${monthlySeries.length} months` },
              {
                label: "Average / month",
                value: formatCents(monthlySeries.length ? Math.round(allTotal / monthlySeries.length) : 0),
                sub: "paid orders only",
              },
              { label: "Best month", value: formatCents(bestMonth.total_cents), sub: `${monthLabel(bestMonth.month)} · ${bestMonth.orders} orders` },
            ];
    const barChart = (
      items: { label: string; title: string; total_cents: number }[],
      max: number,
      aria: string
    ) => (
      <div
        className="ops-chart-bars"
        style={{ gridTemplateColumns: `repeat(${Math.max(1, items.length)}, minmax(0, 1fr))` }}
        role="img"
        aria-label={aria}
      >
        {items.map((d, i) => (
          <div key={i} className="ops-chart-bar-col" title={d.title}>
            <span className="ops-chart-bar-value">{compact(d.total_cents)}</span>
            <div className="ops-chart-bar-track">
              <div
                className="ops-chart-bar"
                style={{ height: `${Math.max(2, (d.total_cents / max) * 100)}%` }}
              />
            </div>
            <span className="ops-chart-bar-label">{d.label}</span>
          </div>
        ))}
      </div>
    );
    return (
      <section className="ops-card">
        <div className="ops-tax-head">
          <h3>Sales charts</h3>
          <div className="ops-filters">
            <select
              aria-label="Sales chart month"
              value={selected.month}
              onChange={(e) => setTaxMonth(e.target.value)}
            >
              {monthly.map((m) => (
                <option key={m.month} value={m.month}>
                  {monthLabel(m.month)}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="ops-chart-tabs" role="tablist" aria-label="Chart view">
          {(["daily", "weekly", "monthly"] as const).map((v) => (
            <button
              key={v}
              type="button"
              role="tab"
              aria-selected={chartView === v}
              className={chartView === v ? "ops-chart-tab active" : "ops-chart-tab"}
              onClick={() => setChartView(v)}
            >
              {v === "daily" ? "Daily" : v === "weekly" ? "Weekly" : "Monthly"}
            </button>
          ))}
        </div>
        <div className="ops-chart-summary">
          {summary.map((s) => (
            <div key={s.label}>
              <span className="ops-stat-label">{s.label}</span>
              <span className="ops-chart-big">{s.value}</span>
              <span className="ops-stat-sub">{s.sub}</span>
            </div>
          ))}
        </div>
        {chartView === "daily" && (
          <>
            <div>
              <p className="ops-chart-title">Daily sales — {monthLabel(selected.month)}</p>
              <div className="ops-chart-readout" aria-live="polite">
                <span className="ops-chart-readout-date">{fmtDate(selectedDay.date)}</span>
                <span className="ops-chart-readout-value">
                  {formatCents(selectedDay.total_cents)} · {selectedDay.orders} orders
                </span>
                <span className="ops-chart-readout-hint">Tap a bar for its date</span>
              </div>
              <div
                className="ops-chart-daily-bars"
                style={{ gridTemplateColumns: `repeat(${chartDaily.length}, minmax(0, 1fr))` }}
                role="img"
                aria-label={`Daily sales bar chart for ${monthLabel(selected.month)}, best day ${fmtDate(bestDay.date)} at ${formatCents(bestDay.total_cents)}`}
              >
                {chartDaily.map((d) => (
                  <button
                    key={d.date}
                    type="button"
                    className="ops-chart-daily-col"
                    title={`${fmtDate(d.date)}: ${formatCents(d.total_cents)}, ${d.orders} orders`}
                    aria-label={`${fmtDate(d.date)}: ${formatCents(d.total_cents)}, ${d.orders} orders`}
                    onClick={() => setChartDay(d.date)}
                    onMouseEnter={() => setChartDay(d.date)}
                  >
                    <span className="ops-chart-daily-value">
                      {d.date === selectedDay.date || d.day === bestDay.day ? compact(d.total_cents) : ""}
                    </span>
                    <span className="ops-chart-daily-track">
                      <span
                        className={d.date === selectedDay.date ? "ops-chart-bar selected" : "ops-chart-bar"}
                        style={{ height: `${Math.max(2, (d.total_cents / maxDaily) * 100)}%` }}
                      />
                    </span>
                    <span className="ops-chart-daily-label">{fmtDate(d.date)}</span>
                  </button>
                ))}
              </div>
            </div>
            <div>
              <p className="ops-chart-title">Day of week — total for {monthLabel(selected.month)}</p>
              {barChart(
                dow.map((d) => ({
                  label: d.name,
                  title: `${d.full}: ${formatCents(d.total_cents)} total, ${d.orders} orders, avg ${formatCents(d.days ? Math.round(d.total_cents / d.days) : 0)} per day (${d.days} days)`,
                  total_cents: d.total_cents,
                })),
                maxDow,
                "Sales by day of week, Sunday to Saturday"
              )}
            </div>
          </>
        )}
        {chartView === "weekly" && (
          <div>
            <p className="ops-chart-title">Weekly sales — last {weekly.length} weeks (Sun–Sat)</p>
            {barChart(
              weekly.map((w) => ({
                label: w.label,
                title: `Week of ${w.start}: ${formatCents(w.total_cents)}, ${w.orders} orders`,
                total_cents: w.total_cents,
              })),
              maxWeekly,
              "Weekly sales, last 12 weeks"
            )}
          </div>
        )}
        {chartView === "monthly" && (
          <div>
            <p className="ops-chart-title">Monthly sales</p>
            {barChart(
              monthlySeries.map((m) => ({
                label: monthLabel(m.month).split(" ")[0].slice(0, 3),
                title: `${monthLabel(m.month)}: ${formatCents(m.total_cents)}, ${m.orders} orders`,
                total_cents: m.total_cents,
              })),
              maxMonthly,
              "Monthly sales by month"
            )}
          </div>
        )}
        {sources.length > 0 && (
          <div>
            <p className="ops-chart-title">Orders by source — {monthLabel(selected.month)}</p>
            <div className="ops-chart-sources">
              {sources.map((s) => (
                <div key={s.source} className="ops-chart-source-row">
                  <span className="ops-chart-source-label">
                    {s.label} · {s.orders}
                  </span>
                  <div className="ops-chart-source-track">
                    <div
                      className="ops-chart-source-bar"
                      style={{ width: `${Math.max(2, (s.revenue_cents / maxSource) * 100)}%` }}
                    />
                  </div>
                  <span className="ops-chart-source-value">{formatCents(s.revenue_cents)}</span>
                </div>
              ))}
            </div>
          </div>
        )}
        <p className="ops-muted">
          Paid website/app/kiosk orders only, Denver time — same scope as the
          tax report below. Clover and marketplaces are not included.
        </p>
      </section>
    );
  }

  function renderMonthlyTax() {
    const monthly = reports?.monthly ?? [];
    const selected =
      monthly.find((m) => m.month === taxMonth) ?? monthly[0] ?? null;
    const row = (label: string, value: string, strong = false) => (
      <tr key={label} className={strong ? "ops-total-row" : undefined}>
        <td>{label}</td>
        <td className="num">{value}</td>
      </tr>
    );
    return (
      <section className="ops-card">
        <div className="ops-tax-head">
          <h3>Monthly tax report</h3>
          {monthly.length > 0 && selected && (
            <div className="ops-filters">
              <select
                aria-label="Tax report month"
                value={selected.month}
                onChange={(e) => setTaxMonth(e.target.value)}
              >
                {monthly.map((m) => (
                  <option key={m.month} value={m.month}>
                    {monthLabel(m.month)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="ops-btn primary"
                onClick={() => downloadTaxCsv(selected)}
              >
                Download CSV
              </button>
            </div>
          )}
        </div>
        {!selected ? (
          <p className="ops-muted">No paid orders yet.</p>
        ) : (
          <>
            <div className="ops-tax-big">
              <span className="ops-stat-label">
                Tax collected — {monthLabel(selected.month)}
              </span>
              <span className="ops-tax-value">
                {formatCents(selected.tax_cents)}
              </span>
              <span className="ops-stat-sub">
                8% on taxable sales of {formatCents(selected.taxable_cents)}
              </span>
            </div>
            <div className="ops-table-wrap">
              <table className="ops-table">
                <tbody>
                  {row("Orders", String(selected.orders))}
                  {row("Food sales", formatCents(selected.food_sales_cents))}
                  {row("Discounts", `−${formatCents(selected.discount_cents)}`)}
                  {row("Taxable sales", formatCents(selected.taxable_cents))}
                  {row("Tax collected (8%)", formatCents(selected.tax_cents))}
                  {row("Delivery fees collected", formatCents(selected.delivery_fee_cents))}
                  {selected.service_fee_cents > 0 &&
                    row("Service fees", formatCents(selected.service_fee_cents))}
                  {row("Tips", formatCents(selected.tip_cents))}
                  {row("Total collected", formatCents(selected.total_cents), true)}
                  {row("Average order", formatCents(selected.avg_order_cents))}
                  {row(
                    `Pickup/curbside — ${selected.pickup_orders} orders`,
                    formatCents(selected.pickup_revenue_cents)
                  )}
                  {row(
                    `Delivery — ${selected.delivery_orders} orders`,
                    formatCents(selected.delivery_revenue_cents)
                  )}
                  {(selected.by_source ?? [])
                    .filter((s) => s.orders > 0)
                    .map((s) =>
                      row(
                        `From ${s.label} — ${s.orders} orders`,
                        formatCents(s.revenue_cents)
                      )
                    )}
                </tbody>
              </table>
            </div>
          </>
        )}
        <p className="ops-muted">
          Paid website/app/kiosk orders only — test and unpaid orders excluded.
          This does not include Clover counter sales or DoorDash/Grubhub/Uber
          Eats. For tax filing, combine all channels.
        </p>
      </section>
    );
  }

  function renderGiftCards() {
    if (!giftData) return <div className="panel"><p>Loading gift cards…</p></div>;
    if (!giftData.ready) return <div className="panel"><h3>🎁 Gift Cards</h3>
      <p>Not set up yet — run <code>supabase/gift-card-schema.sql</code> in Supabase SQL Editor, then Refresh.</p></div>;
    const money = (c:number) => `$${(c/100).toFixed(2)}`;
    return (<div className="panel"><h3>🎁 Gift Cards</h3>
      <p>Sold: <strong>{money(giftData.sold_cents)}</strong> · Redeemed: <strong>{money(giftData.redeemed_cents)}</strong> · Still on cards: <strong>{money(giftData.outstanding_cents)}</strong></p>
      <p className="ops-muted">Gift card sales are separate from food sales. Tax is charged when the card is used on an order.</p>
      {giftData.cards.length === 0 ? <p>No gift cards yet.</p> : (
      <div style={{overflowX:"auto"}}><table><thead><tr>
        <th>Code</th><th>Amount</th><th>Balance</th><th>Buyer</th><th>Receiver</th><th>Delivery</th><th>Status</th><th></th>
      </tr></thead><tbody>
      {giftData.cards.map((c:any) => (<tr key={c.id}>
        <td>{c.code}</td><td>{money(c.amount_cents)}</td><td>{money(c.balance_cents)}</td>
        <td>{c.from_name}<br/><span className="ops-muted">{c.from_email}</span></td>
        <td>{c.to_name}<br/><span className="ops-muted">{c.to_email}</span></td>
        <td>{c.delivery_date}{c.receiver_sent_at ? " ✓ sent" : ""}</td><td>{c.status}</td>
        <td>{c.paid_at && (c.status === "active" ? (
          <button type="button" className="ops-btn" onClick={async () => {
            await fetch("/api/admin/gift-cards", { method:"POST", headers:{Authorization:`Bearer ${session?.access_token}`,"Content-Type":"application/json"}, body: JSON.stringify({action:"deactivate",id:c.id}) });
            setGiftData(null);
          }}>Deactivate</button>) : c.status === "deactivated" ? (
          <button type="button" className="ops-btn" onClick={async () => {
            await fetch("/api/admin/gift-cards", { method:"POST", headers:{Authorization:`Bearer ${session?.access_token}`,"Content-Type":"application/json"}, body: JSON.stringify({action:"activate",id:c.id}) });
            setGiftData(null);
          }}>Activate</button>) : null)}</td>
      </tr>))}
      </tbody></table></div>)}
    </div>);
  }

  function renderReports() {
    if (!reports) return <p className="ops-muted">Loading reports…</p>;
    return (
      <>
        {renderSalesCharts()}
        {renderMonthlyTax()}
        <section className="ops-card">
          <h3>Last 30 days</h3>
          <p className="ops-muted">Cancelled orders are excluded. Revenue counts paid orders only.</p>
          <div className="ops-table-wrap">
            <table className="ops-table">
              <thead>
                <tr>
                  <th>Day</th>
                  <th>Orders</th>
                  <th>Revenue</th>
                </tr>
              </thead>
              <tbody>
                {[...reports.days].reverse().map((d) => (
                  <tr key={d.date}>
                    <td>{d.date}</td>
                    <td className="num">{d.orders}</td>
                    <td className="num">{formatCents(d.revenue_cents)}</td>
                  </tr>
                ))}
                <tr className="ops-total-row">
                  <td>Total</td>
                  <td className="num">{reports.totals.orders}</td>
                  <td className="num">{formatCents(reports.totals.revenue_cents)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
        <section className="ops-card">
          <h3>Top dishes (last 30 days)</h3>
          <div className="ops-table-wrap">
            <table className="ops-table">
              <thead>
                <tr>
                  <th>Dish</th>
                  <th>Quantity</th>
                  <th>Revenue</th>
                </tr>
              </thead>
              <tbody>
                {reports.top_dishes.map((d) => (
                  <tr key={d.name}>
                    <td>{d.name}</td>
                    <td className="num">{d.qty}</td>
                    <td className="num">{formatCents(d.revenue_cents)}</td>
                  </tr>
                ))}
                {reports.top_dishes.length === 0 && (
                  <tr>
                    <td colSpan={3} className="ops-muted">No dishes sold in this period.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </>
    );
  }

  async function changeRole(id: string, role: string, email: string | null) {
    try {
      await panelAct(
        { action: "set_staff_role", id, role },
        `Role updated${email ? ` for ${email}` : ""}: ${role}.`
      );
      setStaffData(null); // section effect reloads the list
    } catch {
      /* panelAct already showed the error */
    }
  }

  function renderStaff() {
    if (!staffData) return <p className="ops-muted">Loading staff…</p>;
    const roleChoices: { role: string; label: string }[] = [
      { role: "kitchen", label: "Make Kitchen" },
      { role: "staff", label: "Make Staff" },
      { role: "customer", label: "Make Customer" },
    ];
    return (
      <section className="ops-card">
        <h3>Accounts</h3>
        <p className="ops-muted">
          Fixed roles (Sami): <strong>abdolsami24@gmail.com</strong> = Admin,{' '}
          <strong>market3126@gmail.com</strong> = Kitchen. Everyone else is a Customer.
        </p>
        {!staffData.emails_available && (
          <div className="fee-msg err">
            Email addresses could not be loaded from Supabase Auth — showing account ids
            and roles only.
          </div>
        )}
        <div className="ops-table-wrap">
          <table className="ops-table">
            <thead>
              <tr>
                <th>Email</th>
                <th>Name</th>
                <th>Role</th>
                <th>Phone</th>
                <th>Joined</th>
                <th>Last sign-in</th>
              </tr>
            </thead>
            <tbody>
              {staffData.people.map((p) => (
                <tr key={p.id}>
                  <td>{p.email ?? <span className="ops-muted">{p.id.slice(0, 8)}…</span>}</td>
                  <td>{p.display_name ?? "—"}</td>
                  <td>
                    <span className={`ops-chip${p.role === "staff" ? " strong" : ""}`}>{p.role}</span>
                    <div className="ops-btn-row" style={{ marginTop: 6 }}>
                      {roleChoices
                        .filter(() => false)
                        .filter((c) => c.role !== p.role)
                        .map((c) => (
                          <button
                            key={c.role}
                            type="button"
                            className="ops-btn small"
                            disabled={busy}
                            onClick={() => changeRole(p.id, c.role, p.email)}
                          >
                            {c.label}
                          </button>
                        ))}
                    </div>
                  </td>
                  <td>{p.phone ?? "—"}</td>
                  <td>{fmtTime(p.created_at)}</td>
                  <td>{p.last_sign_in_at ? fmtTime(p.last_sign_in_at) : "—"}</td>
                </tr>
              ))}
              {staffData.people.length === 0 && (
                <tr>
                  <td colSpan={6} className="ops-muted">No accounts found.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    );
  }

  function renderAudit() {
    if (!auditData) return <p className="ops-muted">Loading audit log…</p>;
    if (!auditData.available) {
      return (
        <section className="ops-card">
          <h3>Audit log</h3>
          <p>
            The audit table does not exist yet. Run{" "}
            <code>supabase/admin-panel-schema.sql</code> in the Supabase SQL Editor, then
            reopen this section. Admin changes are still being made — they are simply not
            recorded until the table exists.
          </p>
        </section>
      );
    }
    return (
      <section className="ops-card">
        <h3>Audit log — latest 100</h3>
        <div className="ops-table-wrap">
          <table className="ops-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Actor</th>
                <th>Action</th>
                <th>Detail</th>
              </tr>
            </thead>
            <tbody>
              {auditData.entries.map((e) => (
                <tr key={e.id}>
                  <td>{fmtTime(e.created_at)}</td>
                  <td>{e.actor ?? "—"}</td>
                  <td>{e.action}</td>
                  <td>
                    <code className="ops-detail-json">{JSON.stringify(e.detail)}</code>
                  </td>
                </tr>
              ))}
              {auditData.entries.length === 0 && (
                <tr>
                  <td colSpan={4} className="ops-muted">No admin actions recorded yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    );
  }

  function renderSecurity() {
    const user = session?.user;
    return (
      <>
        <section className="ops-card">
          <h3>Signed in as</h3>
          <div className="ops-detail-grid">
            <span>Email</span>
            <strong>{user?.email ?? "—"}</strong>
            <span>Account id</span>
            <strong className="ops-mono">{user?.id ?? "—"}</strong>
            <span>Role</span>
            <strong>staff</strong>
          </div>
          <div className="ops-btn-row">
            <button
              type="button"
              className="ops-btn"
              disabled={busy}
              onClick={async () => {
                const supabase = getBrowserClient();
                if (!supabase || !user?.email) return;
                setBusy(true);
                setMsg("");
                const { error } = await supabase.auth.resetPasswordForEmail(user.email, {
                  redirectTo: `${window.location.origin}/admin`,
                });
                setMsg(
                  error
                    ? "Could not send the recovery email."
                    : `Password recovery email sent to ${user.email}.`
                );
                setBusy(false);
              }}
            >
              Send password recovery email
            </button>
            <button type="button" className="ops-btn" onClick={signOut}>
              Sign out
            </button>
          </div>
        </section>
        <section className="ops-card">
          <h3>Access & status</h3>
          <ul className="ops-notes">
            <li>
              This panel and the kitchen APIs accept only signed-in accounts whose profile
              role is <strong>staff</strong> (checked on the server for every request).
              Customer accounts can never open them.
            </li>
            <li>
              All admin data moves through server routes using the service-role key; the
              database tables themselves stay closed to the public (RLS on, no public
              policies).
            </li>
            {security ? (
              <>
                <li>
                  Payments:{" "}
                  {security.test_mode ? (
                    <strong className="ops-status-off">
                      NO STRIPE KEY — production checkout fails closed (503); test-paid
                      only happens in local development.
                    </strong>
                  ) : (
                    <strong className="ops-status-on">LIVE — Stripe is configured.</strong>
                  )}
                </li>
                <li>
                  TV board test mode: {security.board_test_mode ? "ON" : "OFF"} ·
                  Database: {security.supabase_configured ? "configured" : "not configured"}
                </li>
                <li>
                  DoorDash Drive delivery:{" "}
                  {security.doordash_mode === "live" ? (
                    <strong className="ops-status-on">
                      LIVE — real DoorDash credentials are configured.
                    </strong>
                  ) : (
                    <strong className="ops-status-off">
                      NOT CONFIGURED — no DoorDash credentials yet, so DoorDash is not
                      offered in production (mock is development-only, fail-closed).
                      Shipday/House cover delivery.
                    </strong>
                  )}{" "}
                  Webhook secret:{" "}
                  {security.doordash_webhook_secret_configured ? "set" : "not set"}
                </li>
                <li>
                  Webhook secrets (all fail closed in production when missing):
                  Stripe {security.stripe_webhook_secret_configured ? "set" : "NOT SET"} ·
                  Shipday token {security.shipday_webhook_token_configured ? "set" : "NOT SET"} ·
                  Square {security.square_webhook_key_configured ? "set" : "NOT SET"} ·
                  Cron {security.cron_secret_configured ? "set" : "NOT SET"}
                </li>
                <li>
                  Twilio SMS:{" "}
                  {security.twilio_configured
                    ? "configured — customers get order texts."
                    : "not configured — customer text messages are skipped."}
                </li>
                <li>
                  Fresh KDS screens:{" "}
                  {security.freshkds_configured
                    ? "configured — paid orders are also sent to the Fresh KDS screens."
                    : "not configured — paid orders go only to this site's kitchen page."}
                </li>
              </>
            ) : (
              <li>Loading server status…</li>
            )}
          </ul>
        </section>
      </>
    );
  }

  // ---- shell -------------------------------------------------------------------

  return (
    <div className="ops-shell">
      <aside className="ops-sidebar">
        <div className="ops-brand">
          <strong>
            Madinah <span className="gold">Market</span>
          </strong>
          <small>Operations</small>
        </div>
        <nav className="ops-nav">
          {NAV.map((group) => (
            <div key={group.group}>
              <div className="ops-eyebrow">{group.group}</div>
              {group.items.map((item) => (
                <button
                  type="button"
                  key={item}
                  aria-current={section === item ? "page" : undefined}
                  onClick={() => setSection(item)}
                >
                  <Icon d={ICONS[item]} />
                  {item}
                  {item === "Orders" && newOrderCount > 0 && (
                    <span className="ops-count">{newOrderCount}</span>
                  )}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <footer className="ops-sidebar-footer">
          <div>3126 S Parker Rd, Aurora, CO 80014</div>
          <div className="ops-muted">{session.user.email}</div>
          <button type="button" onClick={signOut}>
            Sign out
          </button>
        </footer>
      </aside>
      <div className="ops-workspace">
        <div className="ops-topbar">
          <div>
            <div className="ops-location">Madinah Market · Aurora, Colorado</div>
            <h1>{section}</h1>
          </div>
          <button
            type="button"
            className="ops-btn"
            disabled={busy}
            onClick={() => {
              setOverview(null);
              setOrders(null);
              setCatalog(null);
              setReports(null);
              setGiftData(null);
              setStaffData(null);
              setAuditData(null);
              setSecurity(null);
              if (session?.access_token) loadState(session.access_token);
            }}
          >
            Refresh
          </button>
        </div>
        {msg && <div className="fee-msg ok">{msg}</div>}
        {section === "Overview" && renderOverview()}
        {section === "Orders" && renderOrders()}
        {section === "Catalog" && renderCatalog()}
        {section === "Operations" && renderOperations()}
        {section === "Reports" && renderReports()}
        {section === "Gift Cards" && renderGiftCards()}
        {section === "Staff" && renderStaff()}
        {section === "Audit log" && renderAudit()}
        {section === "Security" && renderSecurity()}
      </div>
    </div>
  );
}
