// Free can soda promos (Sami, 2026-12-24; stacking + welcome
// 2026-12-26). Welcome: a signed-in account's FIRST paid order
// with $10+ of food (pickup or delivery) gets a separate
// "Welcome 1 FREE Can Soda" $0 line, one time only — claimed
// atomically at the paid flip (lib/welcomeSoda.ts + SQL), so an
// abandoned checkout never consumes it and two concurrent first
// orders can never both get it. It stacks with the offer below.
// — all day, every day, STACKING:
//   Pickup (incl. curbside/kiosk): every $50 of food -> 2 FREE
//     can soda ($50 = 2, $100 = 4, $150 = 6, $200 = 8, …)
//   Delivery: every $100 of food -> 3 FREE can soda
//     ($100 = 3, $200 = 6, $300 = 9, …)
//
// Rule, identical on client (bag banner) and server (checkout
// enforcement): the FOOD subtotal — sum of line totals including
// chosen options, BEFORE tax, tip, delivery/service fees and
// before any loyalty discount — divided by the fulfillment's
// step, times the sodas per step. The order gets ONE free line
// ("4 FREE Can Soda", id "free-can-soda-4") at $0. The server
// adds it; the client never sends it (buildLines drops any
// free-can-soda-* id if a client tries, e.g. an old reorder),
// so it can never duplicate or be claimed under a threshold.
// At $0 it adds no tax and changes no total. It rides in
// items_json, so the printed ticket (own separated line),
// kitchen board/list, Fresh KDS, Admin, owner email and order
// history all mention it with no extra plumbing.

import type { OrderLine } from "./pricing";

export interface FreeSodaOffer {
  /** First threshold (= one step). */
  threshold_cents: number;
  /** Food cents per stacking step. */
  step_cents: number;
  /** Bag starts pushing ("Add $X more…") this close to a step. */
  near_window_cents: number;
  /** Sodas earned per step. */
  qty: number;
  id: string;
  name: string;
}

const PICKUP_OFFER: FreeSodaOffer = {
  threshold_cents: 5000,
  step_cents: 5000,
  near_window_cents: 1500,
  qty: 2,
  id: "free-can-soda-2",
  name: "2 FREE Can Soda",
};

const DELIVERY_OFFER: FreeSodaOffer = {
  threshold_cents: 10000,
  step_cents: 10000,
  near_window_cents: 3000,
  qty: 3,
  id: "free-can-soda-3",
  name: "3 FREE Can Soda",
};

/** The base offer for a fulfillment type; kiosk passes "pickup". */
export function freeSodaOffer(fulfillment: string): FreeSodaOffer {
  return fulfillment === "delivery" ? DELIVERY_OFFER : PICKUP_OFFER;
}

/** Legacy first-step ids; stacked ids are free-can-soda-<qty>. */
export const FREE_SODA_IDS: readonly string[] = [
  PICKUP_OFFER.id,
  DELIVERY_OFFER.id,
];

/** Welcome-soda line (first paid order $10+ food, one time). */
export const WELCOME_SODA_ID = "welcome-free-can-soda";
export const WELCOME_SODA_NAME = "Welcome 1 FREE Can Soda";
export const WELCOME_SODA_MIN_CENTS = 1000;

export function isWelcomeSodaId(id: string): boolean {
  return id === WELCOME_SODA_ID;
}

/** Any server-added free-soda line id (stacked or welcome).
 *  Client-sent copies (reorder/tamper) are always stripped. */
export function isFreeSodaId(id: string): boolean {
  return /^free-can-soda-\d+$/.test(id) || isWelcomeSodaId(id);
}

/** Pure welcome rule, shared by tests/preview wording. The DB
 *  claim (SQL) is authoritative for prior-paid/claimed state. */
export function welcomeSodaQualifies(args: {
  userId: string | null | undefined;
  subtotal_cents: number;
  canSodaAvailable: boolean;
  hasPriorPaidOrder: boolean;
  alreadyClaimed: boolean;
}): boolean {
  return (
    !!args.userId &&
    args.subtotal_cents >= WELCOME_SODA_MIN_CENTS &&
    args.canSodaAvailable &&
    !args.hasPriorPaidOrder &&
    !args.alreadyClaimed
  );
}

export function hasWelcomeSoda(lines: { id: string }[]): boolean {
  return lines.some((l) => isWelcomeSodaId(l.id));
}

/** Sodas earned at this food subtotal (0 under the first step). */
export function freeSodaQty(
  subtotal_cents: number,
  fulfillment = "pickup"
): number {
  const offer = freeSodaOffer(fulfillment);
  if (subtotal_cents < offer.step_cents) return 0;
  return Math.floor(subtotal_cents / offer.step_cents) * offer.qty;
}

/** Display/ticket name at this subtotal, e.g. "4 FREE Can Soda". */
export function freeSodaName(
  subtotal_cents: number,
  fulfillment = "pickup"
): string {
  return `${freeSodaQty(subtotal_cents, fulfillment)} FREE Can Soda`;
}

/** Food subtotal that earns the NEXT stack step. */
export function freeSodaNextThresholdCents(
  subtotal_cents: number,
  fulfillment = "pickup"
): number {
  const offer = freeSodaOffer(fulfillment);
  return (
    (Math.floor(Math.max(0, subtotal_cents) / offer.step_cents) + 1) *
    offer.step_cents
  );
}

/** Cents still needed for the next stack step (first or next). */
export function freeSodaRemainingCents(
  subtotal_cents: number,
  fulfillment = "pickup"
): number {
  return Math.max(
    0,
    freeSodaNextThresholdCents(subtotal_cents, fulfillment) - subtotal_cents
  );
}

/** True when close enough to the next step to push in the bag. */
export function freeSodaNearNext(
  subtotal_cents: number,
  fulfillment = "pickup"
): boolean {
  return (
    subtotal_cents > 0 &&
    freeSodaRemainingCents(subtotal_cents, fulfillment) <=
      freeSodaOffer(fulfillment).near_window_cents
  );
}

export type FreeSodaState = "quiet" | "near" | "earned";

export function freeSodaState(
  subtotal_cents: number,
  fulfillment = "pickup"
): FreeSodaState {
  if (freeSodaQty(subtotal_cents, fulfillment) > 0) return "earned";
  if (freeSodaNearNext(subtotal_cents, fulfillment)) return "near";
  return "quiet";
}

/** Sami, 2026-12-31: Family Meals already come with drinks, so
 *  their price does NOT count toward free can soda. Other food in
 *  the same order still counts normally. */
export function promoEligibleSubtotalCents(
  lines: { id: string; line_total_cents: number }[]
): number {
  return lines
    .filter((l) => !l.id.startsWith("family-meal-deal") && !isFreeSodaId(l.id))
    .reduce((s, l) => s + l.line_total_cents, 0);
}

export function hasFreeSoda(lines: { id: string }[]): boolean {
  return lines.some((l) => isFreeSodaId(l.id));
}

/**
 * Server enforcement: returns the order lines with the stacked
 * free-soda line for this fulfillment appended exactly once
 * when the food subtotal qualifies, and without any free line
 * when it does not (e.g. items removed under the threshold, or
 * fulfillment switched). Any pre-existing free line is stripped
 * first, so the result is always 0 or 1 free lines and the
 * subtotal is never inflated by the promo itself.
 */
export function applyFreeSodaPromo(
  lines: OrderLine[],
  fulfillment: string,
  canSodaAvailable = true
): OrderLine[] {
  const base = lines.filter((l) => !isFreeSodaId(l.id));
  // Never promise soda the kitchen has marked sold out (or removed
  // from the menu): the ticket line would force a substitution or a
  // refusal at pickup.
  if (!canSodaAvailable) return base;
  const subtotal = promoEligibleSubtotalCents(base);
  const qty = freeSodaQty(subtotal, fulfillment);
  if (qty === 0) return base;
  return [
    ...base,
    {
      id: `free-can-soda-${qty}`,
      name: `${qty} FREE Can Soda`,
      qty: 1,
      unit_price_cents: 0,
      line_total_cents: 0,
    },
  ];
}
