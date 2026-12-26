// Square Terminal payments for the counter kiosk (2026-11-28) —
// server-side only. The kiosk takes NO card data itself: it asks
// Square to collect the order total on the store's paired Square
// Terminal (Terminal API), and the order becomes a real paid order
// only when Square reports the checkout COMPLETED (webhook first,
// kiosk polling as the safety net). PCI stays entirely with Square.
//
// CONFIGURATION (owner pastes into Vercel; absence = "not
// configured" and the kiosk keeps its pay-at-counter flow untouched):
//   SQUARE_ACCESS_TOKEN          Square app access token
//   SQUARE_LOCATION_ID           the store's Square location id
//   SQUARE_WEBHOOK_SIGNATURE_KEY webhook subscription signature key
//   SQUARE_ENVIRONMENT           "production" | anything else =
//                                sandbox (the default until the owner
//                                flips it)
// The paired Terminal's device_id is NOT an env var: it is stored in
// site_settings under `square_config` by the Admin pairing flow
// (Operations → Square Terminal), the same storage pattern the
// printer bridge uses for `printer_config`.
//
// isSquareConfigured() — token + location + paired device — is the
// ONE predicate the whole feature keys on: the kiosk page uses it to
// label the bag button, and /api/kiosk/order uses it to choose the
// card path. Until all three exist, nothing about the kiosk changes.
//
// FINALIZE reuses lib/orders.markOrderPaid — the exact function the
// Stripe webhook uses — so a Square-paid kiosk order gets the same
// single paid transition as a web order: auto-accept, loyalty earn
// (checked-in orders), owner email, Fresh KDS send, and the printer
// bridge's automatic first print (it only ever prints paid orders).
// markOrderPaid's own guard (flip only from 'unpaid') makes finalize
// idempotent across webhook + polling racing each other.

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { getServiceClient, supabaseConfigured } from "./supabase/server";
import { getOrder, markOrderPaid } from "./orders";

/** Pinned Square API version (supports tip_settings + tip_money on
 *  Terminal checkouts and deadline_duration). */
export const SQUARE_VERSION = "2024-04-17";

const CONFIG_KEY = "square_config";

export interface SquareConfig {
  device_id: string | null;
}

export interface SquareDevice {
  id: string;
  name: string | null;
  product_type: string | null;
  status: string | null;
  location_id: string | null;
}

export interface SquareCheckout {
  id: string;
  status: string; // PENDING | IN_PROGRESS | COMPLETED | CANCELED | CANCEL_REQUESTED | FAILED
  payment_ids: string[];
  reference_id: string | null;
  amount_cents?: number | null;
}

export function squareEnvironment(): "sandbox" | "production" {
  return process.env.SQUARE_ENVIRONMENT === "production"
    ? "production"
    : "sandbox";
}

function squareBaseUrl(): string {
  return squareEnvironment() === "production"
    ? "https://connect.squareup.com"
    : "https://connect.squareupsandbox.com";
}

function squareToken(): string | null {
  return process.env.SQUARE_ACCESS_TOKEN || null;
}

export function squareLocationId(): string | null {
  return process.env.SQUARE_LOCATION_ID || null;
}

/** Env half of the configuration (token + location), no DB read. */
export function squareEnvConfigured(): boolean {
  return Boolean(squareToken() && squareLocationId());
}

// ---- Stored config (site_settings.square_config) ---------------------------

async function readSquareConfig(): Promise<SquareConfig> {
  try {
    const supabase = getServiceClient();
    const { data, error } = await supabase
      .from("site_settings")
      .select("value")
      .eq("key", CONFIG_KEY)
      .maybeSingle();
    if (error || !data) return { device_id: null };
    const value = (data as { value: unknown }).value;
    if (value && typeof value === "object") {
      const deviceId = (value as { device_id?: unknown }).device_id;
      return {
        device_id: typeof deviceId === "string" && deviceId ? deviceId : null,
      };
    }
    return { device_id: null };
  } catch {
    return { device_id: null };
  }
}

export async function saveSquareDeviceId(deviceId: string | null): Promise<void> {
  const supabase = getServiceClient();
  const { error } = await supabase.from("site_settings").upsert(
    {
      key: CONFIG_KEY,
      value: { device_id: deviceId },
      updated_at: new Date().toISOString(),
    },
    { onConflict: "key" }
  );
  if (error) throw error;
}

/**
 * The one configuration predicate (see the header comment). Fail-soft:
 * any error reads as NOT configured, so a broken Square setup can
 * never take the live kiosk down with it.
 */
/**
 * Sandbox Square on the production deployment must never take
 * "payments" that mark real orders paid (a sandbox checkout
 * completes with test cards and no money). VERCEL_ENV distinguishes
 * the production deployment from previews, where sandbox is fine.
 */
export function squareSandboxInProduction(): boolean {
  return (
    process.env.VERCEL_ENV === "production" &&
    squareEnvironment() !== "production"
  );
}

export async function isSquareConfigured(): Promise<boolean> {
  if (squareSandboxInProduction()) return false;
  if (!squareEnvConfigured() || !supabaseConfigured()) return false;
  const config = await readSquareConfig();
  return Boolean(config.device_id);
}

/** Everything the kiosk order route needs, in one fail-soft read. */
export async function getSquareRuntime(): Promise<{
  configured: boolean;
  deviceId: string | null;
}> {
  if (
    squareSandboxInProduction() ||
    !squareEnvConfigured() ||
    !supabaseConfigured()
  ) {
    return { configured: false, deviceId: null };
  }
  const config = await readSquareConfig();
  return { configured: Boolean(config.device_id), deviceId: config.device_id };
}

// ---- Square API (plain fetch, no dependencies) -----------------------------

export class SquareApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function squareFetch<T>(
  path: string,
  init: { method: string; body?: unknown }
): Promise<T> {
  const token = squareToken();
  if (!token) throw new SquareApiError(0, "Square access token is not set.");
  const res = await fetch(`${squareBaseUrl()}${path}`, {
    method: init.method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const data = (await res.json().catch(() => null)) as
    | (T & { errors?: { code?: string; detail?: string }[] })
    | null;
  if (!res.ok) {
    const detail =
      data?.errors?.[0]?.detail ||
      data?.errors?.[0]?.code ||
      `Square API error (HTTP ${res.status})`;
    throw new SquareApiError(res.status, detail);
  }
  if (!data) throw new SquareApiError(res.status, "Empty Square response.");
  return data as T;
}

interface CheckoutResponse {
  checkout: {
    id: string;
    status: string;
    payment_ids?: string[];
    reference_id?: string;
    amount_money?: { amount?: number; currency?: string };
  };
}

function toCheckout(raw: CheckoutResponse["checkout"]): SquareCheckout {
  return {
    id: raw.id,
    status: raw.status,
    payment_ids: raw.payment_ids ?? [],
    reference_id: raw.reference_id ?? null,
    amount_cents:
      raw.amount_money?.currency === "USD" &&
      typeof raw.amount_money.amount === "number"
        ? raw.amount_money.amount
        : null,
  };
}

/**
 * Sends a payment request to the paired Terminal. The kiosk collects
 * the tip itself, so the Terminal's own tip prompt is suppressed the
 * documented Square way: device_options.tip_settings.allow_tipping =
 * false, with the tip carried as the checkout's tip_money (a portion
 * of amount_money, which is the FULL total the customer pays).
 * deadline_duration PT2M matches the kiosk waiting screen's own
 * 120-second countdown — the Terminal gives up when the kiosk does.
 */
export async function createTerminalCheckout(args: {
  orderId: number;
  totalCents: number;
  tipCents: number;
  deviceId: string;
}): Promise<SquareCheckout> {
  const data = await squareFetch<CheckoutResponse>("/v2/terminals/checkouts", {
    method: "POST",
    body: {
      idempotency_key: `kiosk-order-${args.orderId}`,
      checkout: {
        amount_money: { amount: args.totalCents, currency: "USD" },
        reference_id: String(args.orderId),
        note: `Madinah Market order #${args.orderId}`,
        ...(args.tipCents > 0
          ? { tip_money: { amount: args.tipCents, currency: "USD" } }
          : {}),
        device_options: {
          device_id: args.deviceId,
          skip_receipt_screen: true,
          tip_settings: { allow_tipping: false },
          // NOTE: no show_itemized_cart here — Square rejects the
          // field entirely (even false) unless the checkout carries
          // a Square order_id, which kiosk checkouts don't (live
          // 400 BAD_REQUEST, 2026-11-29). Omitting it is the default
          // "don't show" behavior anyway.
        },
        deadline_duration: "PT2M",
      },
    },
  });
  return toCheckout(data.checkout);
}

export async function getTerminalCheckout(
  checkoutId: string
): Promise<SquareCheckout> {
  const data = await squareFetch<CheckoutResponse>(
    `/v2/terminals/checkouts/${encodeURIComponent(checkoutId)}`,
    { method: "GET" }
  );
  return toCheckout(data.checkout);
}

export async function cancelTerminalCheckout(
  checkoutId: string
): Promise<SquareCheckout> {
  const data = await squareFetch<CheckoutResponse>(
    `/v2/terminals/checkouts/${encodeURIComponent(checkoutId)}/cancel`,
    { method: "POST", body: {} }
  );
  return toCheckout(data.checkout);
}

/**
 * Creates a one-time pairing code (Devices API). The owner types the
 * returned code on the Terminal (Settings → Device code) and the
 * Terminal pairs to this app + the store location.
 */
export async function createDeviceCode(): Promise<{
  id: string;
  code: string;
}> {
  const locationId = squareLocationId();
  if (!locationId) {
    throw new SquareApiError(0, "Square location id is not set.");
  }
  const data = await squareFetch<{
    device_code: { id: string; code: string };
  }>("/v2/devices/codes", {
    method: "POST",
    body: {
      idempotency_key: randomUUID(),
      device_code: {
        product_type: "TERMINAL_API",
        name: "Madinah Kiosk",
        location_id: locationId,
      },
    },
  });
  return { id: data.device_code.id, code: data.device_code.code };
}

/** Lists the account's devices (newest pairing flow reads these). */
export async function listDevices(): Promise<SquareDevice[]> {
  const data = await squareFetch<{ devices?: Record<string, unknown>[] }>(
    "/v2/devices?limit=100",
    { method: "GET" }
  );
  return (data.devices ?? []).map((d) => {
    const attrs =
      d.attributes && typeof d.attributes === "object"
        ? (d.attributes as Record<string, unknown>)
        : {};
    const str = (v: unknown) => (typeof v === "string" && v ? v : null);
    return {
      id: String(d.id ?? ""),
      name: str(d.name) ?? str(attrs.name),
      product_type: str(d.product_type) ?? str(attrs.type),
      status: str(d.status),
      location_id: str(d.location_id),
    };
  });
}

export interface SquareDeviceCode {
  id: string;
  code: string | null;
  status: string | null; // UNPAIRED | PAIRED | EXPIRED (Square's values)
  device_id: string | null;
  product_type: string | null;
}

/**
 * Lists the store location's recent device codes (Devices API). A
 * code the Terminal consumed reads status PAIRED and carries the
 * device_id it paired — the deterministic pairing record, kept as
 * the fallback for when ListDevices does not surface the
 * Terminal-API device itself.
 */
export async function listDeviceCodes(): Promise<SquareDeviceCode[]> {
  const locationId = squareLocationId();
  if (!locationId) return [];
  const data = await squareFetch<{
    device_codes?: Record<string, unknown>[];
  }>(
    `/v2/devices/codes?location_id=${encodeURIComponent(locationId)}&limit=100`,
    { method: "GET" }
  );
  return (data.device_codes ?? []).map((c) => {
    const str = (v: unknown) => (typeof v === "string" && v ? v : null);
    return {
      id: String(c.id ?? ""),
      code: str(c.code),
      status: str(c.status),
      device_id: str(c.device_id),
      product_type: str(c.product_type),
    };
  });
}

// ---- Webhook signature --------------------------------------------------------

/**
 * Square signs each webhook POST: base64(HMAC-SHA256(signature_key,
 * notification_url + raw_body)), sent in the
 * x-square-hmacsha256-signature header. Returns true when the key is
 * not configured (setup staging — the caller logs that it accepted
 * unverified) or when the signature matches.
 */
export function verifySquareWebhook(
  rawBody: string,
  signature: string | null,
  notificationUrl: string
): boolean {
  const key = process.env.SQUARE_WEBHOOK_SIGNATURE_KEY;
  // Fail closed in production: an unset signature key must never
  // accept forged "paid" events. Dev/sandbox staging may proceed
  // unverified (the route logs it).
  if (!key) return process.env.NODE_ENV !== "production";
  if (!signature) return false;
  const expected = createHmac("sha256", key)
    .update(notificationUrl + rawBody)
    .digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function squareWebhookKeySet(): boolean {
  return Boolean(process.env.SQUARE_WEBHOOK_SIGNATURE_KEY);
}

// ---- Order finalize / clear ---------------------------------------------------

interface SquareOrderRow {
  id: number;
  payment_status: string;
  kitchen_status: string;
  source?: string | null;
  square_checkout_id?: string | null;
  square_payment_id?: string | null;
  /** Monthly display number — absent until the monthly schema runs. */
  monthly_key?: string | null;
  monthly_number?: number | null;
}

/** Reads an order with its Square columns; retries without them when
 *  supabase/square-schema.sql has not run yet (fail-soft). */
export async function getSquareOrder(
  orderId: number
): Promise<SquareOrderRow | null> {
  const supabase = getServiceClient();
  // Top tier also carries the monthly display number for the kiosk
  // done screen; pre-monthly-migration it errors and we fall through.
  const withMonthly = await supabase
    .from("orders")
    .select(
      "id, payment_status, kitchen_status, square_checkout_id, square_payment_id, monthly_key, monthly_number, source"
    )
    .eq("id", orderId)
    .maybeSingle();
  if (!withMonthly.error) {
    return (withMonthly.data as SquareOrderRow) ?? null;
  }
  const withSquare = await supabase
    .from("orders")
    .select("id, payment_status, kitchen_status, square_checkout_id, square_payment_id, source")
    .eq("id", orderId)
    .maybeSingle();
  if (!withSquare.error) {
    return (withSquare.data as SquareOrderRow) ?? null;
  }
  const plain = await supabase
    .from("orders")
    .select("id, payment_status, kitchen_status")
    .eq("id", orderId)
    .maybeSingle();
  if (plain.error) throw plain.error;
  return (plain.data as SquareOrderRow) ?? null;
}

/**
 * Finds the order a Terminal checkout belongs to: by the stored
 * square_checkout_id, falling back to the checkout's reference_id
 * (our order id, stamped at creation) — the fallback keeps the
 * webhook useful even before the schema migration has run.
 */
export async function findOrderForCheckout(
  checkout: SquareCheckout
): Promise<number | null> {
  const supabase = getServiceClient();
  try {
    const { data, error } = await supabase
      .from("orders")
      .select("id")
      .eq("square_checkout_id", checkout.id)
      .maybeSingle();
    if (!error && data) return (data as { id: number }).id;
  } catch {
    // square columns not migrated yet — fall through to reference_id.
  }
  const ref = Number(checkout.reference_id);
  if (Number.isInteger(ref) && ref > 0) return ref;
  return null;
}

/**
 * The one finalize path (webhook + polling share it): flips an
 * awaiting kiosk order to a real paid order through markOrderPaid —
 * the same single transition web orders take — after recording the
 * Square payment id (best-effort). Idempotent: an order that is no
 * longer 'unpaid' is left exactly as it is.
 */
export async function finalizeSquareOrder(
  orderId: number,
  paymentId?: string | null,
  amountCents?: number | null
): Promise<boolean> {
  try {
    const order = await getOrder(orderId);
    if (!order) return false;
    if (order.payment_status !== "unpaid") {
      // Already final — but a prior finalize may have died after
      // the paid flip and before its side-effects. Re-run
      // markOrderPaid's idempotent repair path (gift apply,
      // monthly number, loyalty earn, Fresh KDS) instead of
      // acknowledging the webhook/poll and stranding them, exactly
      // as a Stripe webhook retry does.
      await markOrderPaid(
        orderId,
        order.payment_status === "test_paid" ? "test_paid" : "paid"
      );
      return true;
    }
    // Amount check (same rule as Stripe): a COMPLETED checkout for
    // a different amount than this order's due (total minus gift
    // tender) must never mark it paid.
    if (
      typeof amountCents !== "number" ||
      amountCents !==
        order.total_cents - Number(order.gift_card_cents ?? 0)
    ) {
      console.error(
        `[square] checkout amount ${amountCents} != order ${orderId} due — NOT finalizing.`
      );
      return false;
    }
    if (order.kitchen_status === "cleared") {
      // The kiosk cancelled/timed out a moment before Square
      // reported COMPLETED — the money WAS taken, so the order must
      // surface after all: restore it to 'new' (markOrderPaid then
      // auto-accepts it like any paid order). This can only happen
      // on a genuine COMPLETED, never for a failed/cancelled one.
      await getServiceClient()
        .from("orders")
        .update({ kitchen_status: "new" })
        .eq("id", orderId)
        .eq("payment_status", "unpaid");
    }
    if (paymentId) {
      try {
        await getServiceClient()
          .from("orders")
          .update({ square_payment_id: paymentId })
          .eq("id", orderId);
      } catch {
        // square-schema.sql not run yet — the payment id is a
        // nice-to-have; finalizing the order matters more.
      }
    }
    await markOrderPaid(orderId, "paid");
    return true;
  } catch (err) {
    console.error("[square] finalize failed:", err);
    return false;
  }
}

/**
 * Parks an order whose card payment was cancelled / failed / timed
 * out so it never surfaces: kitchen_status 'cleared' is the feed's
 * own "never show this again" state (the row stays for Admin and
 * reports). Only ever touches still-unpaid orders.
 */
export async function clearSquareOrder(orderId: number): Promise<boolean> {
  try {
    const { error } = await getServiceClient()
      .from("orders")
      .update({ kitchen_status: "cleared" })
      .eq("id", orderId)
      .eq("payment_status", "unpaid");
    if (error) {
      console.error("[square] clear order failed:", error.message);
      return false;
    }
    return true;
  } catch (err) {
    console.error("[square] clear order failed:", err);
    return false;
  }
}

// ---- Admin view -----------------------------------------------------------------

/** Everything the Operations "Square Terminal" card needs. No secrets:
 *  the access token itself never leaves the environment. Fail-soft. */
export async function getSquareAdminView(): Promise<{
  token_set: boolean;
  location_set: boolean;
  environment: "sandbox" | "production";
  device_id: string | null;
  configured: boolean;
}> {
  const token_set = Boolean(squareToken());
  const location_set = Boolean(squareLocationId());
  let device_id: string | null = null;
  try {
    device_id = (await readSquareConfig()).device_id;
  } catch {
    device_id = null;
  }
  return {
    token_set,
    location_set,
    environment: squareEnvironment(),
    device_id,
    configured: Boolean(
      token_set && location_set && device_id && !squareSandboxInProduction()
    ),
  };
}
