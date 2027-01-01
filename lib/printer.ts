// Kitchen Printer — print-bridge state, pairing, jobs and tickets.
//
// The website runs in the cloud and cannot see the restaurant's
// printers, so a small bridge program on the kitchen computer
// (print-bridge/bridge.js) does the discovering and the printing.
// This module is the server half: pairing codes, the bridge token,
// bridge state, the print-job feed and the ticket text. The bridge
// stays dumb — every ticket arrives fully formatted.
//
// Storage: site_settings rows (the table already exists; values are
// jsonb). Four keys, deliberately separated so writers don't collide:
//   printer_token    string — SHA-256 hash of the bridge token. The
//                    raw token exists only on the kitchen computer
//                    and in the one pairing response that created it.
//   printer_pairing  { code, code_hash, expires_at } — the open
//                    6-digit pairing code (15 min, single use). The
//                    plaintext code is kept so the admin card can keep
//                    showing it until it is used or expires; the table
//                    is service-role only and none of these keys are
//                    ever included in the public /api/admin GET.
//   printer_state    BridgeState — written by the bridge endpoints.
//   printer_config   PrinterConfig — written by the admin actions
//                    (selected printer, copies, test ticket, rescan).
//
// FAIL RULES: admin reads fail soft (the card shows "not paired"
// rather than breaking Operations); bridge auth fails CLOSED (any
// doubt → 401). Pairing fails closed too: if the paid-order cutoff
// cannot be snapshotted, pairing errors out instead of risking a
// backlog of old orders printing on first connect.

import { createHash, randomBytes, randomInt, timingSafeEqual } from "crypto";
import { getServiceClient } from "./supabase/server";
import { formatCents, MENU_BY_ID } from "./menu";
import { displayDrinkLabel } from "./drinkLabel";
import { getPricingMenuById } from "./menuDb";
import { formatDenverTime, isNextDaySchedule } from "./hours";
import { encodeQr, qrModuleString } from "./qrcode";
import { siteUrl } from "./stripe";
import { orderSourceLabel } from "./orderSource";
import { familyMealDetail } from "./orderLineDetail";
import {
  formatMonthlyOrderNumber,
  monthlyOrderNumberValue,
} from "./orderNumber";

// ---- Types --------------------------------------------------------------------

export interface BridgePrinter {
  name: string;
  is_default: boolean;
  status: string;
}

export interface BridgeState {
  computer_name: string | null;
  last_seen_at: string | null;
  printers: BridgePrinter[];
  paired_at: string | null;
  /** Only orders with id > cutoff are ever offered to the bridge. */
  cutoff_order_id: number;
  /** Order ids confirmed printed, most recent last, capped at 300. */
  printed_ids: number[];
  /** order id (string key) -> failed attempt count; >= 3 = parked. */
  attempts: Record<string, number>;
  /** Id of the last test ticket the bridge finished (ok or not). */
  test_done_id: string | null;
  /** Reprint request ids the bridge has finished (ok or not), most
   * recent last, capped — the reprint twin of test_done_id. */
  reprint_done_ids: string[];
  rescan_done_at: string | null;
  last_error: string | null;
}

/** One queued ticket reprint, requested from the kitchen list view. */
export interface ReprintRequest {
  id: string;
  order_id: number;
  requested_at: string;
}

export interface PrinterConfig {
  selected_printer: string | null;
  copies: number; // 1–3
  test_job: { id: string; requested_at: string } | null;
  /** Queued ticket reprints (kitchen list view), oldest first. */
  reprint_jobs: ReprintRequest[];
  rescan_requested_at: string | null;
  /**
   * Print ON/OFF switch (Admin → Operations). Missing = ON, so a
   * config written before this field existed keeps printing.
   */
  enabled: boolean;
}

export interface PairingInfo {
  code: string;
  code_hash: string;
  expires_at: string;
  /** Wrong-code attempts against this pairing window (re-audit
   *  2026-12-24: a 6-digit code with no attempt limit was brute-
   *  forceable online during its 15-minute window; 5 misses burn
   *  the code and the owner generates a fresh one). */
  attempts?: number;
}

export interface PrinterStore {
  tokenHash: string | null;
  pairing: PairingInfo | null;
  state: BridgeState;
  config: PrinterConfig;
}

/** The slice of an orders row a ticket needs (the stored shape). */
export interface TicketOrder {
  id: number;
  /** Monthly display number — absent until the monthly schema runs. */
  monthly_key?: string | null;
  monthly_number?: number | null;
  /** Order source — absent/null on orders before tracking existed. */
  source?: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  fulfillment: string;
  delivery_address: string | null;
  /** Curbside car text — absent until supabase/curbside-schema.sql runs. */
  car_description?: string | null;
  /** Order-level checkout note — absent until supabase/order-note-schema.sql runs. */
  note?: string | null;
  /** House Delivery — provider/token, absent until their columns exist. */
  delivery_provider?: string | null;
  driver_token?: string | null;
  items_json: {
    id?: string;
    name: string;
    qty: number;
    line_total_cents: number;
    options?: { group?: string; name: string; price_delta_cents?: number }[];
    instructions?: string;
  }[];
  subtotal_cents: number;
  discount_cents?: number;
  service_fee_cents?: number;
  tax_cents: number;
  delivery_fee_cents: number;
  delivery_markup_cents?: number;
  free_delivery?: boolean;
  tip_cents: number;
  total_cents: number;
  gift_card_cents?: number;
  created_at: string;
  scheduled_for?: string | null;
}

export interface PrintJob {
  job_id: string; // "order:<id>" | "test:<id>"
  kind: "order" | "test";
  order_id?: number;
  printer: string | null;
  copies: number;
  ticket: string;
  /**
   * House Delivery driver QR (null for every other job — Sami's
   * rule: QR exists ONLY on house-delivery tickets). The module map
   * of the driver-page link, drawn by printer app v1.6+ in place of
   * the ticket's @@QR@@ marker line. Older apps ignore the field.
   */
  qr?: { size: number; data: string } | null;
  /** Driver-page URL for Bluetooth printers, whose built-in QR
   * command needs the text itself (the module map above is for the
   * LAN raster path). Null unless this is a House Delivery order. */
  qr_url?: string | null;
}

/**
 * The driver-page URL for a house order, or null when the order is
 * not a house delivery (or has no token yet). This is the ONLY
 * source of driver QR links — ticket, kitchen board and admin all
 * derive from the same token.
 */
export function driverUrlForOrder(order: {
  fulfillment: string;
  delivery_provider?: string | null;
  driver_token?: string | null;
}): string | null {
  if (order.fulfillment !== "delivery") return null;
  if (order.delivery_provider !== "house") return null;
  if (!order.driver_token) return null;
  return `${siteUrl()}/d/${order.driver_token}`;
}

export interface PrinterAdminView {
  paired: boolean;
  connected: boolean;
  computer_name: string | null;
  last_seen_at: string | null;
  printers: BridgePrinter[];
  selected_printer: string | null;
  copies: number;
  pairing_code: string | null;
  pairing_expires_at: string | null;
  test_pending: boolean;
  last_error: string | null;
  parked_count: number;
  /** Print ON/OFF switch state (default ON). */
  enabled: boolean;
}

// ---- Constants ------------------------------------------------------------------

const TOKEN_KEY = "printer_token";
const PAIRING_KEY = "printer_pairing";
const STATE_KEY = "printer_state";
const CONFIG_KEY = "printer_config";

export const PAIRING_TTL_MS = 15 * 60 * 1000;
export const CONNECTED_WITHIN_MS = 60 * 1000;
export const MAX_PRINT_ATTEMPTS = 3;
export const PRINTED_CAP = 300;
export const REPRINT_DONE_CAP = 100;
export const REPRINT_QUEUE_CAP = 20;
// 30 chars: Kitchen App v1.3 renders ticket text at 32px monospace
// (~19.2 dots/char), so 30 chars fill the 576-dot paper width with
// no shrink-to-fit. Employees complained the 42-char ticket font
// was too small to read during service (Sami, 2026-12-11) — fewer,
// bigger characters per line; item names simply wrap more.
export const TICKET_WIDTH = 30;
const MAX_JOBS_PER_POLL = 20;

export const DEFAULT_BRIDGE_STATE: BridgeState = {
  computer_name: null,
  last_seen_at: null,
  printers: [],
  paired_at: null,
  cutoff_order_id: 0,
  printed_ids: [],
  attempts: {},
  test_done_id: null,
  reprint_done_ids: [],
  rescan_done_at: null,
  last_error: null,
};

export const DEFAULT_PRINTER_CONFIG: PrinterConfig = {
  selected_printer: null,
  copies: 1,
  test_job: null,
  reprint_jobs: [],
  rescan_requested_at: null,
  enabled: true,
};

// ---- Pure helpers (harness-tested) ----------------------------------------------

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Constant-time check of a presented bridge token against the stored hash. */
export function tokenMatches(token: string, storedHash: string | null): boolean {
  if (!token || !storedHash) return false;
  const presented = Buffer.from(sha256Hex(token), "utf8");
  const stored = Buffer.from(storedHash, "utf8");
  if (presented.length !== stored.length) return false;
  return timingSafeEqual(presented, stored);
}

export function newPairingCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export type PairingCheck = "ok" | "none" | "expired" | "mismatch";

/** Validates a presented code against the stored pairing (pure). */
export function pairingCheck(
  pairing: PairingInfo | null,
  code: string,
  nowMs: number
): PairingCheck {
  if (!pairing) return "none";
  if (nowMs > Date.parse(pairing.expires_at)) return "expired";
  const presented = Buffer.from(sha256Hex(code.trim()), "utf8");
  const stored = Buffer.from(pairing.code_hash, "utf8");
  if (presented.length !== stored.length || !timingSafeEqual(presented, stored)) {
    return "mismatch";
  }
  return "ok";
}

/** Connected = a sync heartbeat landed within the last 60 seconds. */
export function isBridgeConnected(lastSeenAt: string | null, nowMs: number): boolean {
  if (!lastSeenAt) return false;
  const seen = Date.parse(lastSeenAt);
  return Number.isFinite(seen) && nowMs - seen <= CONNECTED_WITHIN_MS;
}

/** A queued test ticket the bridge has not finished yet. */
export function testJobPending(state: BridgeState, config: PrinterConfig): boolean {
  return Boolean(config.test_job) && state.test_done_id !== config.test_job?.id;
}

/** Queued reprints the bridge has not finished yet, oldest first. */
export function pendingReprints(
  state: BridgeState,
  config: PrinterConfig
): ReprintRequest[] {
  const done = new Set(state.reprint_done_ids);
  return (config.reprint_jobs ?? []).filter((r) => !done.has(r.id));
}

/** Builds one order-ticket job (first print and reprint share this). */
function orderTicketJob(
  jobId: string,
  order: TicketOrder,
  config: PrinterConfig,
  numbers: Record<string, string>
): PrintJob {
  // House Delivery only: the driver QR rides inside the job (the
  // website encodes it; the app just draws the modules).
  const driverUrl = driverUrlForOrder(order);
  const qrMatrix = driverUrl ? encodeQr(driverUrl) : null;
  return {
    job_id: jobId,
    kind: "order",
    order_id: order.id,
    printer: config.selected_printer,
    copies: config.copies,
    ticket: buildTicketText(order, numbers, driverUrl),
    qr: qrMatrix ? { size: qrMatrix.size, data: qrModuleString(qrMatrix) } : null,
    qr_url: driverUrl,
  };
}

/**
 * The orders (already filtered to paid + not cancelled by the caller)
 * that the bridge should print now: after the pairing cutoff, not yet
 * printed, and not parked after repeated failures. Oldest first.
 */
export function pendingOrderJobs<
  T extends { id: number; created_at?: string; scheduled_for?: string | null }
>(
  state: BridgeState,
  orders: T[],
  nowMs: number = Date.now()
): T[] {
  const printed = new Set(state.printed_ids);
  // Auto-print must not silently skip a fresh order: an order paid in
  // the last 3 hours prints even if the cutoff passed it (e.g. paid
  // while the switch was OFF / bridge was down). Older skipped orders
  // stay skipped — no backlog flood. Exactly-once via printed_ids.
  const recentMs = 3 * 60 * 60 * 1000;
  // Hard age guard (2026-12-17 flood): printed_ids is capped, so very
  // old printed orders eventually fall out of it while still sitting
  // above the original pairing cutoff — without this guard they look
  // unprinted again and reprint by the hundred. An auto ticket is
  // only useful near its order time, so auto-print stops 48 hours
  // after creation; a future scheduled pickup is the one exception
  // (paid early, bridge down, still needs its ticket). Anything older
  // can still be reprinted by hand from the kitchen list.
  const maxAutoAgeMs = 48 * 60 * 60 * 1000;
  return orders
    .filter((o) => o.id > state.cutoff_order_id ||
      (o.created_at ? nowMs - new Date(o.created_at).getTime() < recentMs : false))
    .filter((o) => {
      const createdMs = o.created_at ? new Date(o.created_at).getTime() : NaN;
      if (Number.isFinite(createdMs) && nowMs - createdMs < maxAutoAgeMs) return true;
      const scheduledMs = o.scheduled_for ? new Date(o.scheduled_for).getTime() : NaN;
      return Number.isFinite(scheduledMs) && scheduledMs > nowMs;
    })
    .filter((o) => !printed.has(o.id))
    .filter((o) => (state.attempts[String(o.id)] ?? 0) < MAX_PRINT_ATTEMPTS)
    .sort((a, b) => a.id - b.id);
}

/**
 * Composes one poll's job list (pure): the queued TEST ticket first —
 * it flows even while printing is OFF, so Test print always works —
 * then the queued REPRINTS (kitchen list view), then the pending
 * order tickets; reprints and order tickets flow ONLY when printing
 * is enabled. `orders` must already be filtered to paid + not
 * cancelled. `reprintOrders` holds the orders behind the queued
 * reprint requests (fetched by id, WITHOUT the pairing cutoff — an
 * order the cutoff skipped can still be reprinted); a request whose
 * order is missing here (cancelled / unpaid since queueing) is
 * skipped silently and simply never prints.
 */
export function composeJobs(
  state: BridgeState,
  config: PrinterConfig,
  orders: TicketOrder[],
  numbers: Record<string, string>,
  nowIso: string,
  reprintOrders: TicketOrder[] = []
): PrintJob[] {
  const jobs: PrintJob[] = [];
  if (testJobPending(state, config) && config.test_job) {
    jobs.push({
      job_id: `test:${config.test_job.id}`,
      kind: "test",
      printer: config.selected_printer,
      copies: config.copies,
      ticket: buildTestTicketText(nowIso),
    });
  }
  if (!config.enabled) return jobs;
  const byId = new Map(reprintOrders.map((o) => [o.id, o]));
  const reprintedIds = new Set<number>();
  for (const req of pendingReprints(state, config)) {
    const order = byId.get(req.order_id);
    if (order) {
      jobs.push(orderTicketJob(`reprint:${req.id}`, order, config, numbers));
      reprintedIds.add(order.id);
    }
  }
  // An order being reprinted in this same poll must not ALSO go out as
  // its auto-print job — one ticket per order per poll.
  const pending = pendingOrderJobs(state, orders)
    .filter((o) => !reprintedIds.has(o.id))
    .slice(0, MAX_JOBS_PER_POLL);
  for (const order of pending) {
    jobs.push(orderTicketJob(`order:${order.id}`, order, config, numbers));
  }
  return jobs;
}

/**
 * The cutoff after an OFF→ON flip (pure): advance to the current max
 * paid order id, never backwards — orders paid while printing was OFF
 * are skipped instead of flooding the printer when it comes back on.
 */
export function cutoffAfterEnable(state: BridgeState, maxPaidOrderId: number): number {
  return Math.max(state.cutoff_order_id, Math.max(0, Math.floor(maxPaidOrderId) || 0));
}

/**
 * Trims printed_ids to its cap AND advances the cutoff past every id
 * that falls out (mutates the draft state). Without the cutoff move,
 * an evicted old order sits above the pairing cutoff looking
 * unprinted and auto-prints again — the 2026-12-17 flood of ~100 old
 * tickets once total orders passed the 300 cap. The 3-hour recency
 * exception in pendingOrderJobs still rescues a just-paid order the
 * cutoff passes, and manual reprint ignores the cutoff entirely.
 */
function trimPrintedIds(next: BridgeState): void {
  if (next.printed_ids.length <= PRINTED_CAP) return;
  const evicted = next.printed_ids.slice(0, next.printed_ids.length - PRINTED_CAP);
  next.printed_ids = next.printed_ids.slice(-PRINTED_CAP);
  for (const id of evicted) {
    if (id > next.cutoff_order_id) next.cutoff_order_id = id;
  }
}

/**
 * Applies one bridge ack to the state (pure — returns a new object).
 * A successful order ack is exactly-once: the id joins printed_ids and
 * the job can never be offered again. A failed ack counts an attempt;
 * at MAX_PRINT_ATTEMPTS the job parks (pendingOrderJobs excludes it)
 * and the error is kept for the admin card. A test ack — success OR
 * failure — completes that test ticket (one attempt per queueing;
 * staff press Test print again for another try).
 */
export function applyAck(
  state: BridgeState,
  job:
    | { kind: "order"; order_id: number }
    | { kind: "test"; test_id: string }
    | { kind: "reprint"; reprint_id: string; order_id?: number },
  ok: boolean,
  error: string | null
): BridgeState {
  const next: BridgeState = {
    ...state,
    printed_ids: [...state.printed_ids],
    attempts: { ...state.attempts },
    reprint_done_ids: [...state.reprint_done_ids],
  };
  const message = (error ?? "").trim().slice(0, 300) || "Print failed";
  if (job.kind === "test") {
    next.test_done_id = job.test_id;
    next.last_error = ok ? null : message;
    return next;
  }
  if (job.kind === "reprint") {
    // One attempt per queueing, exactly like a test ticket: success
    // OR failure completes the request (staff tap Reprint again for
    // another try) and a failure is kept for the admin card.
    if (!next.reprint_done_ids.includes(job.reprint_id)) {
      next.reprint_done_ids.push(job.reprint_id);
    }
    if (next.reprint_done_ids.length > REPRINT_DONE_CAP) {
      next.reprint_done_ids = next.reprint_done_ids.slice(-REPRINT_DONE_CAP);
    }
    // A successful reprint IS the ticket printing: mark the order
    // printed so the auto-print catch-up does not send a duplicate
    // of an order staff already reprinted by hand. A failed reprint
    // leaves it unprinted, so auto-print can still deliver it.
    if (ok && job.order_id && job.order_id > 0) {
      if (!next.printed_ids.includes(job.order_id)) {
        next.printed_ids.push(job.order_id);
      }
      trimPrintedIds(next);
      delete next.attempts[String(job.order_id)];
    }
    next.last_error = ok ? null : message;
    return next;
  }
  const key = String(job.order_id);
  if (ok) {
    if (!next.printed_ids.includes(job.order_id)) {
      next.printed_ids.push(job.order_id);
    }
    trimPrintedIds(next);
    delete next.attempts[key];
    next.last_error = null;
  } else {
    next.attempts[key] = (next.attempts[key] ?? 0) + 1;
    next.last_error = message;
  }
  return next;
}

/** Sanitizes a printer list reported by the bridge (pure). */
export function sanitizePrinters(raw: unknown): BridgePrinter[] {
  if (!Array.isArray(raw)) return [];
  const out: BridgePrinter[] = [];
  for (const entry of raw.slice(0, 50)) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const name = typeof e.name === "string" ? e.name.trim().slice(0, 120) : "";
    if (!name) continue;
    out.push({
      name,
      is_default: e.is_default === true,
      status: typeof e.status === "string" ? e.status.trim().slice(0, 40) : "Unknown",
    });
  }
  return out;
}

export function normalizeState(raw: unknown): BridgeState {
  const base = { ...DEFAULT_BRIDGE_STATE };
  if (!raw || typeof raw !== "object") return base;
  const r = raw as Record<string, unknown>;
  return {
    computer_name: typeof r.computer_name === "string" ? r.computer_name : null,
    last_seen_at: typeof r.last_seen_at === "string" ? r.last_seen_at : null,
    printers: sanitizePrinters(r.printers),
    paired_at: typeof r.paired_at === "string" ? r.paired_at : null,
    cutoff_order_id:
      typeof r.cutoff_order_id === "number" && Number.isFinite(r.cutoff_order_id)
        ? Math.max(0, Math.floor(r.cutoff_order_id))
        : 0,
    printed_ids: Array.isArray(r.printed_ids)
      ? r.printed_ids
          .filter((n): n is number => typeof n === "number" && Number.isFinite(n))
          .slice(-PRINTED_CAP)
      : [],
    attempts:
      r.attempts && typeof r.attempts === "object"
        ? Object.fromEntries(
            Object.entries(r.attempts as Record<string, unknown>).filter(
              (e): e is [string, number] =>
                typeof e[1] === "number" && Number.isFinite(e[1]) && e[1] > 0
            )
          )
        : {},
    test_done_id: typeof r.test_done_id === "string" ? r.test_done_id : null,
    reprint_done_ids: Array.isArray(r.reprint_done_ids)
      ? r.reprint_done_ids
          .filter((s): s is string => typeof s === "string" && s.length > 0)
          .slice(-REPRINT_DONE_CAP)
      : [],
    rescan_done_at: typeof r.rescan_done_at === "string" ? r.rescan_done_at : null,
    last_error: typeof r.last_error === "string" ? r.last_error : null,
  };
}

export function normalizeConfig(raw: unknown): PrinterConfig {
  const base = { ...DEFAULT_PRINTER_CONFIG };
  if (!raw || typeof raw !== "object") return base;
  const r = raw as Record<string, unknown>;
  const copies =
    typeof r.copies === "number" && Number.isFinite(r.copies)
      ? Math.min(3, Math.max(1, Math.floor(r.copies)))
      : 1;
  const testJob =
    r.test_job && typeof r.test_job === "object"
      ? (r.test_job as Record<string, unknown>)
      : null;
  const reprintJobs: ReprintRequest[] = [];
  if (Array.isArray(r.reprint_jobs)) {
    for (const entry of r.reprint_jobs.slice(-REPRINT_QUEUE_CAP)) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      const orderId =
        typeof e.order_id === "number" && Number.isFinite(e.order_id)
          ? Math.floor(e.order_id)
          : 0;
      if (typeof e.id !== "string" || !e.id || orderId <= 0) continue;
      reprintJobs.push({
        id: e.id,
        order_id: orderId,
        requested_at:
          typeof e.requested_at === "string"
            ? e.requested_at
            : new Date(0).toISOString(),
      });
    }
  }
  return {
    selected_printer:
      typeof r.selected_printer === "string" && r.selected_printer.trim()
        ? r.selected_printer.slice(0, 120)
        : null,
    copies,
    test_job:
      testJob && typeof testJob.id === "string" && testJob.id
        ? {
            id: testJob.id,
            requested_at:
              typeof testJob.requested_at === "string"
                ? testJob.requested_at
                : new Date(0).toISOString(),
          }
        : null,
    reprint_jobs: reprintJobs,
    rescan_requested_at:
      typeof r.rescan_requested_at === "string" ? r.rescan_requested_at : null,
    // Only an explicit false turns printing off — anything else
    // (missing key, older config, junk) means ON.
    enabled: r.enabled === false ? false : true,
  };
}

// ---- Ticket text (pure) -----------------------------------------------------------

const W = TICKET_WIDTH;

function center(text: string): string {
  const t = text.slice(0, W);
  const pad = Math.max(0, Math.floor((W - t.length) / 2));
  return " ".repeat(pad) + t;
}

/** Word-wraps text to the ticket width; every returned line is <= W. */
function wrap(text: string, indent = 0, hangIndent = indent): string[] {
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = " ".repeat(indent);
  let curIndent = indent;
  for (const word of words) {
    const candidate = current.trim() === "" ? current + word : `${current} ${word}`;
    if (candidate.length <= W) {
      current = candidate;
    } else {
      if (current.trim() !== "") lines.push(current);
      curIndent = hangIndent;
      current = " ".repeat(curIndent) + word;
      // A single word longer than the width is hard-split.
      while (current.length > W) {
        lines.push(current.slice(0, W));
        current = " ".repeat(curIndent) + current.slice(W).trimStart();
      }
    }
  }
  if (current.trim() !== "") lines.push(current);
  return lines;
}

/** "Label .......... $1.23" on one line when it fits, else label lines + amount line. */
function moneyRow(label: string, amount: string): string[] {
  if (label.length + 1 + amount.length <= W) {
    return [label + " ".repeat(W - label.length - amount.length) + amount];
  }
  return [...wrap(label), " ".repeat(Math.max(0, W - amount.length)) + amount];
}

function denverDateTime(iso: string): string {
  // Flash Order style (Sami's photo, 2026-12-16): full date on the
  // left, time with seconds on the right, one line.
  try {
    const d = new Date(iso);
    const date = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Denver",
      month: "long",
      day: "numeric",
      year: "numeric",
    }).format(d);
    const time = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Denver",
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
    }).format(d);
    if (date.length + 1 + time.length <= W) {
      return date + " ".repeat(W - date.length - time.length) + time;
    }
    return `${date} ${time}`;
  } catch {
    return iso;
  }
}

/**
 * Shortens an option/extra name so it fits ONE ticket line
 * ("  + " + name <= W). Ticket-only wording; e.g.
 * "Meal Deal - Pita Bread + Coca-Cola (Regular), 16.9 fl. oz"
 * becomes "Meal Deal Pita+Bottle Coke" — bottle vs can must be
 * readable on the ticket (Sami, 2026-12-25).
 */
function shortenOption(name: string): string {
  const max = W - 4;
  let s = displayDrinkLabel(name)
    .replace(/[—–]/g, "-")
    .replace(/\(regular\)/gi, "")
    .replace(/\s*\(?16\.9\s*fl\.?\s*oz\)?/gi, "")
    .replace(/coca-cola/gi, "Coke")
    .replace(/french fries/gi, "Fries")
    .replace(/pita bread/gi, "Pita")
    .replace(/\s*×\s*/g, "x")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^meal deal\s*-\s*/i, "Meal Deal ")
    .replace(/\s*\+\s*/g, "+");
  if (s.length > max) s = s.replace(/Bottle Coke/g, "Btl Coke").replace(/Bottle Diet/g, "Btl Diet").replace(/Bottle /g, "Btl ");
  if (s.length > max) s = s.replace(/^meal deal\s+/i, "");
  if (s.length > max) s = s.slice(0, max).trimEnd();
  return s;
}

/**
 * The plain-text kitchen ticket for one order — the same content as
 * the /kitchen page's printed ticket (same merged delivery-fee rule:
 * DoorDash fee + markup as ONE line, FREE under the promotion), laid
 * out for an 80mm roll at 48 characters per line.
 */
export function buildTicketText(
  order: TicketOrder,
  numbers?: Record<string, string>,
  driverUrl?: string | null
): string {
  const lines: string[] = [];
  const rule = "=".repeat(W);
  const dash = "-".repeat(W);
  // Flash Order style (Sami, 2026-12-16): name first, clean lines.
  const custName =
    order.customer_name?.trim() || `Order ${formatMonthlyOrderNumber(order)}`;
  for (let i = 0; i < 6; i++) lines.push("");
  lines.push(denverDateTime(order.created_at));
  lines.push(...wrap(custName));
  lines.push(...wrap(`Online Order ${formatCents(order.total_cents)} Payment`));
  lines.push(rule);
  if (order.scheduled_for) {
    // Scheduled ("for later") orders get a boxed banner instead of one
    // small line — a plain-text ticket has a single font size, so caps,
    // stars and full-width rules are what draw the kitchen's eye to it.
    // (This one line serves every fulfillment; delivery orders say
    // DELIVERY LATER, pickup/curbside say PICKUP LATER.) One-day-ahead
    // orders (placed today, pickup tomorrow) say TOMORROW + the time on
    // the second line, keyed to the order's creation date so reprints
    // read the same as the first print. The big first line never
    // changes — the printer app's big-print rule keys on it.
    const laterWord =
      order.fulfillment === "delivery" ? "DELIVERY LATER" : "PICKUP LATER";
    const whenLine = isNextDaySchedule(order.scheduled_for, order.created_at)
      ? `*** TOMORROW ${formatDenverTime(order.scheduled_for)} ***`
      : `*** AT ${formatDenverTime(order.scheduled_for)} ***`;
    lines.push(dash, center(`*** ${laterWord} ***`), center(whenLine), dash);
  } else {
    const mode =
      order.fulfillment === "delivery"
        ? order.delivery_provider === "house" ? "HOUSE DELIVERY" : "DELIVERY"
        : order.fulfillment === "curbside" ? "CURBSIDE" : "PICKUP";
    lines.push(dash, center(mode), dash);
  }
  if (order.customer_phone?.trim()) lines.push(...wrap(`Phone: ${order.customer_phone.trim()}`));
  if (order.fulfillment === "curbside" && order.car_description?.trim()) {
    lines.push(...wrap(`CAR: ${order.car_description.trim()}`));
  }
  if (order.fulfillment === "delivery" && order.delivery_address?.trim()) {
    lines.push(...wrap(`DELIVERY: ${order.delivery_address.trim()}`));
  }
  if (order.note?.trim()) {
    lines.push(...wrap(`NOTE: ${order.note.trim()}`));
  }
  lines.push(dash);
  // Sami's rule (2026-12-11): employees/kitchen see the items and the
  // order TOTAL only — no itemized prices, no subtotal/tax/fee/tip
  // breakdown on the kitchen ticket. Customers still see full detail
  // on the website and in their order email.
  // Sami (2026-12-24): separate main items with a line; every extra
  // on its own ONE line so nothing hides (CAN SODA was missed when
  // options wrapped together). Long option names are shortened for
  // the ticket only — stored names/prices are untouched.
  const items = order.items_json ?? [];
  items.forEach((line, index) => {
    if (index > 0) lines.push(dash);
    const num = line.id ? numbers?.[line.id] : undefined;
    const name =
      num && !line.name.startsWith("#") ? `${num} ${line.name}` : line.name;
    lines.push(...wrap(`${line.qty} x ${name}`));
    const famDetail = familyMealDetail(line);
    if (famDetail) lines.push(...wrap(famDetail, 2, 4));
    for (const opt of line.options ?? []) {
      lines.push(`  + ${shortenOption(opt.name)}`);
    }
    if (line.instructions?.trim()) {
      lines.push(...wrap(`NOTE: ${line.instructions.trim()}`, 2, 4));
    }
  });
  lines.push(dash);
  // Flash Order footer (Sami's photo, 2026-12-16): "For Here #108
  // from Flash Order", blank line, then Ticket/From/Type/Store/Name,
  // Paid between a thin rule and a thick one. From shows the recorded
  // order source (iOS app / Android app / Website / Kiosk); orders
  // from before source tracking say Online — never a guessed device.
  // Type mirrors the fulfillment the kitchen must act on.
  const typeWord =
    order.fulfillment === "delivery"
      ? "Delivery"
      : order.fulfillment === "curbside"
        ? "Curbside"
        : "Pickup";
  lines.push(
    ...wrap(`${typeWord} ${formatMonthlyOrderNumber(order)} from Online Order`)
  );
  lines.push("");
  lines.push(...wrap(`Ticket #: ${monthlyOrderNumberValue(order)}`));
  lines.push(`From: ${order.source ? orderSourceLabel(order.source) : "Online"}`);
  lines.push(...wrap(`Type: ${typeWord}`));
  lines.push("Store: Madinah Market");
  lines.push(...wrap(`Name: ${custName}`));
  if ((order.gift_card_cents ?? 0) > 0) {
    lines.push(dash, `Gift card -${formatCents(order.gift_card_cents ?? 0)}`,
      `Due ${formatCents(Math.max(0, order.total_cents - (order.gift_card_cents ?? 0)))}`);
  }
  lines.push(dash, "Paid", rule);
  // House Delivery ONLY (Sami's rule — DoorDash/Shipday tickets
  // never carry a QR): the driver scans this code on the paper
  // ticket to get the address in Google Maps plus the customer
  // details. The @@QR@@ marker line is where printer app v1.6+
  // draws the real QR image (the module map rides in the job).
  if (driverUrl) {
    lines.push(
      dash,
      center("** HOUSE DELIVERY **"),
      center("DRIVER: SCAN FOR DIRECTIONS"),
      "@@QR@@",
      dash
    );
  }
  lines.push("");
  return lines.join("\n");
}

/** The queued test ticket — unmistakable, so it is never confused with an order. */
export function buildTestTicketText(nowIso: string): string {
  const rule = "=".repeat(W);
  const lines = [
    rule,
    center("MADINAH MARKET"),
    center("www.denverhalal.com"),
    center("720-763-0786"),
    rule,
    "",
    center("*** TEST PRINT ***"),
    "",
    center("If you can read this,"),
    center("the kitchen printer works."),
    "",
    center(denverDateTime(nowIso)),
    rule,
    "",
  ];
  return lines.join("\n");
}

// ---- Storage (site_settings) -------------------------------------------------------

/** A printer store read FAILED (vs. the row simply being absent). */
export class PrinterStoreReadError extends Error {
  constructor(key: string, cause?: unknown) {
    super(`Could not read printer setting "${key}".`);
    this.name = "PrinterStoreReadError";
    if (cause !== undefined) this.cause = cause;
  }
}

async function readKey(key: string): Promise<unknown> {
  // Absent row -> null (defaults are correct for a fresh install).
  // Read ERROR -> throw: defaulting state/config on error meant
  // cutoff 0 + enabled true, i.e. reprinting the whole backlog
  // (the 2026-12-17 flood) after any transient DB hiccup. Callers
  // fail closed: no jobs, no config overwrite with defaults.
  let data: unknown;
  try {
    const supabase = getServiceClient();
    const result = await supabase
      .from("site_settings")
      .select("value")
      .eq("key", key)
      .maybeSingle();
    if (result.error) throw result.error;
    data = result.data;
  } catch (err) {
    throw new PrinterStoreReadError(key, err);
  }
  if (!data) return null;
  return (data as { value: unknown }).value ?? null;
}

async function writeKey(key: string, value: unknown): Promise<void> {
  const supabase = getServiceClient();
  const { error } = await supabase
    .from("site_settings")
    .upsert(
      { key, value, updated_at: new Date().toISOString() },
      { onConflict: "key" }
    );
  if (error) throw error;
}

async function deleteKey(key: string): Promise<void> {
  const supabase = getServiceClient();
  const { error } = await supabase.from("site_settings").delete().eq("key", key);
  if (error) throw error;
}

// ---- Pairing attempt gate (audit 2026-12-25) --------------------------------
// The 5-wrong-codes burn used to be a read-modify-write counter on
// the pairing row: N parallel guesses all read attempts=0 and all
// wrote attempts=1, so the 6-digit code was brute-forceable online
// inside its 15-minute window (the route's 1s delay does not
// serialize parallel requests). A stolen pairing hands out print
// jobs with customer names/phones/addresses and the house-driver
// QR, so the cap must hold under concurrency. Each attempt first
// INSERTs a uniquely-keyed reservation row (atomic) and only then
// counts reservations for this pairing: at most 5 attempts can ever
// observe a count <= 5, so at most 5 guesses are ever checked —
// including a correct one arriving in the same parallel batch.
// Over-cap reservations delete themselves, keeping storage bounded.
const PAIRING_ATTEMPT_PREFIX = "printer_pairing_attempt:";
export const PAIRING_MAX_ATTEMPTS = 5;

async function reservePairingAttempt(codeHash: string): Promise<number> {
  const supabase = getServiceClient();
  const key = `${PAIRING_ATTEMPT_PREFIX}${codeHash}:${randomBytes(8).toString("hex")}`;
  const { error } = await supabase
    .from("site_settings")
    .insert({ key, value: { at: new Date().toISOString() } });
  if (error) throw new PrinterStoreReadError(PAIRING_KEY, error);
  const { count, error: countError } = await supabase
    .from("site_settings")
    .select("key", { count: "exact", head: true })
    .like("key", `${PAIRING_ATTEMPT_PREFIX}${codeHash}:%`);
  if (countError) throw new PrinterStoreReadError(PAIRING_KEY, countError);
  const total = count ?? PAIRING_MAX_ATTEMPTS + 1;
  if (total > PAIRING_MAX_ATTEMPTS) {
    // Over the cap: remove our own reservation so a flood cannot
    // fill site_settings; the pairing itself is burned by the caller.
    await supabase.from("site_settings").delete().eq("key", key);
  }
  return total;
}

async function clearPairingAttempts(codeHash?: string): Promise<void> {
  try {
    const supabase = getServiceClient();
    await supabase
      .from("site_settings")
      .delete()
      .like(
        "key",
        codeHash
          ? `${PAIRING_ATTEMPT_PREFIX}${codeHash}:%`
          : `${PAIRING_ATTEMPT_PREFIX}%`
      );
  } catch {
    /* stale reservations are keyed by code hash; a fresh code has a
       fresh hash, so leftovers can never block a new pairing */
  }
}

/** Deletes the open pairing only if it is still the counted one. */
async function burnPairing(codeHash: string): Promise<void> {
  try {
    const fresh = await getPrinterStore();
    if (fresh.pairing?.code_hash === codeHash) await deleteKey(PAIRING_KEY);
  } catch {
    /* a leftover pairing still expires on its own */
  }
}

export async function getPrinterStore(): Promise<PrinterStore> {
  const [tokenRaw, pairingRaw, stateRaw, configRaw] = await Promise.all([
    readKey(TOKEN_KEY),
    readKey(PAIRING_KEY),
    readKey(STATE_KEY),
    readKey(CONFIG_KEY),
  ]);
  const pairing =
    pairingRaw && typeof pairingRaw === "object"
      ? (pairingRaw as PairingInfo)
      : null;
  return {
    tokenHash: typeof tokenRaw === "string" && tokenRaw ? tokenRaw : null,
    pairing:
      pairing && typeof pairing.code_hash === "string" && typeof pairing.expires_at === "string"
        ? pairing
        : null,
    state: normalizeState(stateRaw),
    config: normalizeConfig(configRaw),
  };
}

async function saveState(state: BridgeState): Promise<void> {
  await writeKey(STATE_KEY, state);
}

async function saveConfig(config: PrinterConfig): Promise<void> {
  await writeKey(CONFIG_KEY, config);
}

// ---- Admin side ----------------------------------------------------------------------

/** Everything the Operations "Kitchen printer" card needs. Fail-soft. */
export async function getPrinterAdminView(): Promise<PrinterAdminView> {
  const empty: PrinterAdminView = {
    paired: false,
    connected: false,
    computer_name: null,
    last_seen_at: null,
    printers: [],
    selected_printer: null,
    copies: 1,
    pairing_code: null,
    pairing_expires_at: null,
    test_pending: false,
    last_error: null,
    parked_count: 0,
    // Read failed: never present the printer as enabled by default.
    enabled: false,
  };
  try {
    const store = await getPrinterStore();
    const now = Date.now();
    const pairingOpen =
      store.pairing && Date.parse(store.pairing.expires_at) > now ? store.pairing : null;
    return {
      paired: Boolean(store.tokenHash),
      connected: isBridgeConnected(store.state.last_seen_at, now),
      computer_name: store.state.computer_name,
      last_seen_at: store.state.last_seen_at,
      printers: store.state.printers,
      selected_printer: store.config.selected_printer,
      copies: store.config.copies,
      pairing_code: pairingOpen ? pairingOpen.code : null,
      pairing_expires_at: pairingOpen ? pairingOpen.expires_at : null,
      test_pending: testJobPending(store.state, store.config),
      last_error: store.state.last_error,
      parked_count: Object.values(store.state.attempts).filter(
        (n) => n >= MAX_PRINT_ATTEMPTS
      ).length,
      enabled: store.config.enabled,
    };
  } catch {
    return empty;
  }
}

/** Opens a fresh 15-minute pairing window and returns the code to show. */
export async function generatePairingCode(): Promise<{ code: string; expires_at: string }> {
  const code = newPairingCode();
  const expires_at = new Date(Date.now() + PAIRING_TTL_MS).toISOString();
  const pairing: PairingInfo = { code, code_hash: sha256Hex(code), expires_at };
  await clearPairingAttempts();
  await writeKey(PAIRING_KEY, pairing);
  return { code, expires_at };
}

/** Revoke / re-pair: kills the token and clears all bridge state. */
export async function revokeBridge(): Promise<void> {
  const store = await getPrinterStore();
  await clearPairingAttempts();
  await deleteKey(TOKEN_KEY);
  await deleteKey(PAIRING_KEY);
  await deleteKey(STATE_KEY);
  await saveConfig({
    ...store.config,
    test_job: null,
    reprint_jobs: [],
    rescan_requested_at: null,
  });
}

export async function selectPrinter(name: string | null): Promise<void> {
  const store = await getPrinterStore();
  await saveConfig({ ...store.config, selected_printer: name });
}

export async function setPrinterCopies(copies: number): Promise<void> {
  const store = await getPrinterStore();
  await saveConfig({
    ...store.config,
    copies: Math.min(3, Math.max(1, Math.floor(copies))),
  });
}

export async function requestRescan(): Promise<void> {
  const store = await getPrinterStore();
  await saveConfig({ ...store.config, rescan_requested_at: new Date().toISOString() });
}

/** The highest paid/test_paid order id right now (0 when there are none). */
async function maxPaidOrderId(): Promise<number> {
  const supabase = getServiceClient();
  const { data, error } = await supabase
    .from("orders")
    .select("id")
    .in("payment_status", ["paid", "test_paid"])
    .order("id", { ascending: false })
    .limit(1);
  if (error) throw new Error("Could not read the orders table.");
  return data && data.length > 0 ? Number((data[0] as { id: unknown }).id) || 0 : 0;
}

/**
 * The print ON/OFF switch (Admin → Operations → Kitchen printer).
 * Turning OFF just stops the jobs feed handing out order tickets (the
 * bridge program is unchanged; a queued test ticket still flows).
 * Turning back ON first advances the print cutoff to the current max
 * paid order id — the same snapshot mechanism as pairing — so orders
 * paid while OFF are skipped rather than printing all at once.
 */
export async function setPrinterEnabled(enabled: boolean): Promise<void> {
  const store = await getPrinterStore();
  if (enabled && !store.config.enabled) {
    const maxId = await maxPaidOrderId();
    // Re-read state before writing: a bridge sync/ack landing during
    // the max-id query must not be overwritten with the stale state
    // (that would resurrect the old cutoff and flood the printer
    // with orders paid while OFF, and/or lose printed_ids).
    const fresh = await getPrinterStore();
    const cutoff = cutoffAfterEnable(fresh.state, maxId);
    if (cutoff !== fresh.state.cutoff_order_id) {
      await saveState({ ...fresh.state, cutoff_order_id: cutoff });
    }
  }
  // Fresh config at write time too (final audit 2026-12-25): the
  // first read's config could predate a reprint/test queued during
  // the max-id query, and saving it would silently drop that queue.
  const fresh = await getPrinterStore();
  await saveConfig({ ...fresh.config, enabled });
}

/** Queues a one-shot test ticket for the bridge's next poll. */
export async function queueTestPrint(): Promise<void> {
  const store = await getPrinterStore();
  const id = randomBytes(6).toString("hex");
  await saveConfig({
    ...store.config,
    test_job: { id, requested_at: new Date().toISOString() },
  });
}

/**
 * Queues ONE ticket reprint for the bridge's next poll (kitchen list
 * view → POST /api/kitchen/reprint). The ticket itself is composed by
 * composeJobs from the orders table, byte-identical to the first
 * print. Rules:
 * - The print ON/OFF switch gates reprints exactly like first prints:
 *   OFF → throw the message the kitchen screen shows verbatim.
 * - One tap = one job: a still-queued reprint of the same order is
 *   returned as-is instead of queueing a duplicate.
 * - Finished requests are pruned from the stored queue here (their
 *   ids live on in state.reprint_done_ids).
 */
export async function queueReprint(
  orderId: number
): Promise<{ id: string; already_queued: boolean }> {
  const store = await getPrinterStore();
  if (!store.config.enabled) {
    throw new Error("Printer is off — turn it on in Admin → Operations");
  }
  const pending = pendingReprints(store.state, store.config).filter(
    (r) => Date.now() - Date.parse(r.requested_at) < 24 * 60 * 60 * 1000
  );
  const existing = pending.find((r) => r.order_id === orderId);
  if (existing) return { id: existing.id, already_queued: true };
  if (pending.length >= REPRINT_QUEUE_CAP) {
    throw new Error("Too many reprints are queued — give the printer a moment.");
  }
  const req: ReprintRequest = {
    id: randomBytes(6).toString("hex"),
    order_id: orderId,
    requested_at: new Date().toISOString(),
  };
  await saveConfig({ ...store.config, reprint_jobs: [...pending, req] });
  return { id: req.id, already_queued: false };
}

// ---- Bridge side -----------------------------------------------------------------------

/**
 * Exchanges a pairing code for the bridge token. The code is consumed
 * (single use) and the paid-order cutoff is snapshotted NOW, so the
 * bridge only ever prints orders paid after pairing. The raw token is
 * returned exactly once — only its hash is stored.
 */
export async function pairBridge(
  code: string,
  computerName: string
): Promise<{ token: string }> {
  const store = await getPrinterStore();
  if (!store.pairing) {
    throw new Error("No pairing code is open — generate one in Admin → Operations first.");
  }
  if (Date.now() > Date.parse(store.pairing.expires_at)) {
    throw new Error("That pairing code has expired — generate a new one in Admin.");
  }
  // Reserve this attempt atomically BEFORE the code is checked, so
  // parallel guesses cannot slip past the cap (see gate above). The
  // correct code as attempt #6 is refused too — the window is burned.
  const attemptNo = await reservePairingAttempt(store.pairing.code_hash);
  if (attemptNo > PAIRING_MAX_ATTEMPTS) {
    await burnPairing(store.pairing.code_hash);
    throw new Error(
      "Too many wrong pairing codes — that code is cancelled. Generate a new one in Admin."
    );
  }
  const check = pairingCheck(store.pairing, code, Date.now());
  if (check !== "ok") {
    if (attemptNo >= PAIRING_MAX_ATTEMPTS) {
      await burnPairing(store.pairing.code_hash);
      throw new Error(
        "Too many wrong pairing codes — that code is cancelled. Generate a new one in Admin."
      );
    }
    throw new Error("Wrong pairing code — check the six digits in Admin and try again.");
  }
  // Snapshot the cutoff BEFORE issuing the token (fail closed: if the
  // orders table cannot be read, pairing fails rather than risking a
  // backlog print on first connect).
  let cutoff: number;
  try {
    cutoff = await maxPaidOrderId();
  } catch {
    throw new Error("Could not read the orders table — pairing stopped, try again.");
  }

  // The pairing must still be the open one: an admin regenerate or
  // revoke landing while this attempt was in flight cancels it —
  // never issue a token for a code that is no longer open.
  const fresh = await getPrinterStore();
  if (fresh.pairing?.code_hash !== store.pairing.code_hash) {
    throw new Error("That pairing code is no longer open — generate a new one in Admin.");
  }
  const token = randomBytes(32).toString("hex");
  const now = new Date().toISOString();
  await writeKey(TOKEN_KEY, sha256Hex(token));
  await deleteKey(PAIRING_KEY);
  await saveState({
    ...DEFAULT_BRIDGE_STATE,
    computer_name: computerName.trim().slice(0, 80) || null,
    last_seen_at: now,
    paired_at: now,
    cutoff_order_id: cutoff,
  });
  return { token };
}

/** Validates the x-bridge-token header. Returns the store, or null (fail closed). */
export async function authenticateBridge(
  token: string | null
): Promise<PrinterStore | null> {
  if (!token) return null;
  const store = await getPrinterStore();
  if (!tokenMatches(token, store.tokenHash)) return null;
  return store;
}

/** True when a rescan was requested after the bridge's last completed scan. */
export function rescanOutstanding(state: BridgeState, config: PrinterConfig): boolean {
  if (!config.rescan_requested_at) return false;
  if (!state.rescan_done_at) return true;
  return Date.parse(config.rescan_requested_at) > Date.parse(state.rescan_done_at);
}

/**
 * Re-reads the store at action time (final audit 2026-12-25). The
 * snapshot authenticateBridge returned can be seconds old by the
 * time sync/jobs/ack run (the route's auto-ready sweep sits between
 * auth and the action), and writing that stale state back would
 * resurrect an old cutoff / drop printed_ids an ack just recorded —
 * duplicate tickets or an OFF-period flood. Null when the token
 * changed under us (revoked / re-paired): the caller must not write
 * state for a pairing that no longer exists.
 */
async function freshStoreForBridge(
  store: PrinterStore
): Promise<PrinterStore | null> {
  const fresh = await getPrinterStore();
  if (!fresh.tokenHash || fresh.tokenHash !== store.tokenHash) return null;
  return fresh;
}

/**
 * Heartbeat: records last-seen, the computer name and (when sent) the
 * printer list; reports back the admin's current choices.
 */
export async function bridgeSync(
  store: PrinterStore,
  input: { computer_name?: unknown; printers?: unknown; rescan_done?: unknown }
): Promise<{
  selected_printer: string | null;
  copies: number;
  rescan_requested: boolean;
  pairing_valid: boolean;
}> {
  const fresh = await freshStoreForBridge(store);
  if (!fresh) {
    return {
      selected_printer: null,
      copies: 1,
      rescan_requested: false,
      pairing_valid: false,
    };
  }
  store = fresh;
  const state: BridgeState = { ...store.state, last_seen_at: new Date().toISOString() };
  if (typeof input.computer_name === "string" && input.computer_name.trim()) {
    state.computer_name = input.computer_name.trim().slice(0, 80);
  }
  if (input.printers !== undefined) {
    state.printers = sanitizePrinters(input.printers);
  }
  if (input.rescan_done === true && store.config.rescan_requested_at) {
    state.rescan_done_at = store.config.rescan_requested_at;
  }
  await saveState(state);
  return {
    selected_printer: store.config.selected_printer,
    copies: store.config.copies,
    rescan_requested: rescanOutstanding(state, store.config),
    pairing_valid: true,
  };
}

/** Menu numbers ("#13") for ticket item names: live menu, built-in fallback. */
async function resolveMenuNumbers(): Promise<Record<string, string>> {
  const numbers: Record<string, string> = {};
  try {
    const byId = await getPricingMenuById();
    for (const [id, item] of Object.entries(byId)) {
      if (item.number) numbers[id] = item.number;
    }
  } catch {
    /* fall through to the built-in menu */
  }
  if (Object.keys(numbers).length === 0) {
    for (const [id, item] of Object.entries(MENU_BY_ID)) {
      if (item.number) numbers[id] = item.number;
    }
  }
  return numbers;
}

/**
 * The pending print jobs for one bridge poll: test ticket first, then
 * orders. When the print switch is OFF the feed returns NO order jobs
 * (the queued test ticket still flows) — gating is entirely here on
 * the server; the bridge program is unchanged.
 */
export async function bridgeJobs(store: PrinterStore): Promise<PrintJob[]> {
  const fresh = await freshStoreForBridge(store);
  if (!fresh) return [];
  const { state, config } = fresh;
  const supabase = getServiceClient();
  // select("*") is deliberate: it picks up optional columns (car
  // text, the order note, ...) whenever their schema file has run and
  // simply omits them before that — printing can never break on a
  // not-yet-migrated database.
  // Exclude already-printed (and parked-after-failures) orders IN the
  // query, not after it: with the exclusion only in memory, the
  // oldest-first limit(100) fills up with printed orders once 100
  // paid orders accumulate after the cutoff, and every newer order
  // silently stops auto-printing. The limit must count only orders
  // that still need a ticket.
  const excludeIds = [
    ...new Set([
      ...state.printed_ids,
      ...Object.entries(state.attempts)
        .filter(([, count]) => count >= MAX_PRINT_ATTEMPTS)
        .map(([id]) => Number(id))
        .filter((id) => Number.isFinite(id) && id > 0),
    ]),
  ];
  let ordersQuery = supabase
    .from("orders")
    .select("*")
    .in("payment_status", ["paid", "test_paid"])
    .neq("kitchen_status", "cancelled")
    // Age-bound in the query itself, mirroring pendingOrderJobs:
    // created in the last 48 hours, or a future scheduled pickup.
    // Without this, old orders that fell out of the capped
    // printed_ids fill the oldest-first limit(100) and flood the
    // printer (2026-12-17) while newer orders never get fetched.
    .or(
      `created_at.gte.${new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString()},` +
        `scheduled_for.gte.${new Date().toISOString()}`
    )
    // Mirror pendingOrderJobs' cutoff/recency rule IN the query too:
    // cutoff-skipped orders (paid while OFF, >3h old, <48h old) are
    // filtered out in memory, so without this they fill the
    // oldest-first limit(100) and newer orders starve until the
    // skipped rows age past 48 hours. A second .or() is ANDed.
    .or(
      `id.gt.${state.cutoff_order_id},` +
        `created_at.gte.${new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString()}`
    );
  if (excludeIds.length > 0) {
    ordersQuery = ordersQuery.not("id", "in", `(${excludeIds.join(",")})`);
  }
  const { data, error } = await ordersQuery
    .order("id", { ascending: true })
    .limit(100);
  if (error) throw error;
  const orders = (data as TicketOrder[]) ?? [];
  // Reprint orders are fetched by id WITHOUT the pairing cutoff: an
  // order the cutoff skipped (e.g. paid during an OFF period) must
  // still reprint. Same paid + not-cancelled guard as the main feed.
  const reprintIds = [...new Set(pendingReprints(state, config).map((r) => r.order_id))];
  let reprintOrders: TicketOrder[] = [];
  if (config.enabled && reprintIds.length > 0) {
    const { data: rData, error: rError } = await supabase
      .from("orders")
      .select("*")
      .in("payment_status", ["paid", "test_paid"])
      .neq("kitchen_status", "cancelled")
      .in("id", reprintIds);
    if (rError) throw rError;
    reprintOrders = (rData as TicketOrder[]) ?? [];
  }
  const needsNumbers =
    config.enabled &&
    (pendingOrderJobs(state, orders).length > 0 || reprintOrders.length > 0);
  const numbers = needsNumbers ? await resolveMenuNumbers() : {};
  return composeJobs(
    state,
    config,
    orders,
    numbers,
    new Date().toISOString(),
    reprintOrders
  );
}

/** Records one print result. Exactly-once lives in applyAck. */
export async function bridgeAck(
  store: PrinterStore,
  jobId: string,
  ok: boolean,
  error: string | null
): Promise<void> {
  const fresh = await freshStoreForBridge(store);
  if (!fresh) return;
  store = fresh;
  let next: BridgeState | null = null;
  if (jobId.startsWith("order:")) {
    const orderId = Math.floor(Number(jobId.slice("order:".length)));
    if (Number.isFinite(orderId) && orderId > 0) {
      next = applyAck(store.state, { kind: "order", order_id: orderId }, ok, error);
    }
  } else if (jobId.startsWith("test:")) {
    const testId = jobId.slice("test:".length);
    // Only the currently queued test ticket can be acked; a stale ack
    // for an old test id is ignored rather than completing a new one.
    if (store.config.test_job && store.config.test_job.id === testId) {
      next = applyAck(store.state, { kind: "test", test_id: testId }, ok, error);
    }
  } else if (jobId.startsWith("reprint:")) {
    const reprintId = jobId.slice("reprint:".length);
    // Same stale-ack guard as test tickets: only a currently queued
    // reprint request can be completed by an ack.
    const reprintReq = (store.config.reprint_jobs ?? []).find(
      (r) => r.id === reprintId
    );
    if (reprintReq) {
      next = applyAck(
        store.state,
        { kind: "reprint", reprint_id: reprintId, order_id: reprintReq.order_id },
        ok,
        error
      );
    }
  }
  if (next) await saveState(next);
}
