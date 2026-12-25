// Free can soda promo (Sami, 2026-12-24) — all day, every day:
//   Pickup (incl. curbside) food subtotal $50+  -> 2 FREE can soda
//   Delivery food subtotal $100+                -> 3 FREE can soda
//
// Rule, identical on client (bag banner) and server (checkout
// enforcement): the FOOD subtotal — sum of line totals including
// chosen options, BEFORE tax, tip, delivery/service fees and
// before any loyalty discount — reaches the fulfillment's
// threshold, and the order gets ONE free line ("2 FREE Can Soda"
// pickup / "3 FREE Can Soda" delivery) at $0. The server adds it;
// the client never sends it (buildLines drops these ids if a
// client tries, e.g. an old reorder), so it can never duplicate
// or be claimed under the threshold. At $0 it adds no tax and
// changes no total. It rides in items_json, so the printed ticket
// (own separated line), kitchen board/list, Fresh KDS, Admin,
// owner email and order history all mention it with no extra
// plumbing.

import type { OrderLine } from "./pricing";

export interface FreeSodaOffer {
  threshold_cents: number;
  /** Bag starts pushing ("Add $X more…") from this subtotal. */
  near_cents: number;
  qty: number;
  id: string;
  name: string;
}

const PICKUP_OFFER: FreeSodaOffer = {
  threshold_cents: 5000,
  near_cents: 3500,
  qty: 2,
  id: "free-can-soda-2",
  name: "2 FREE Can Soda",
};

const DELIVERY_OFFER: FreeSodaOffer = {
  threshold_cents: 10000,
  near_cents: 7000,
  qty: 3,
  id: "free-can-soda-3",
  name: "3 FREE Can Soda",
};

/** The offer for a fulfillment type; kiosk passes "pickup". */
export function freeSodaOffer(fulfillment: string): FreeSodaOffer {
  return fulfillment === "delivery" ? DELIVERY_OFFER : PICKUP_OFFER;
}

export const FREE_SODA_IDS: readonly string[] = [
  PICKUP_OFFER.id,
  DELIVERY_OFFER.id,
];

export type FreeSodaState = "quiet" | "near" | "earned";

export function freeSodaState(
  subtotal_cents: number,
  fulfillment = "pickup"
): FreeSodaState {
  const offer = freeSodaOffer(fulfillment);
  if (subtotal_cents >= offer.threshold_cents) return "earned";
  if (subtotal_cents >= offer.near_cents) return "near";
  return "quiet";
}

/** Cents still needed to earn the free soda (0 when earned). */
export function freeSodaRemainingCents(
  subtotal_cents: number,
  fulfillment = "pickup"
): number {
  return Math.max(
    0,
    freeSodaOffer(fulfillment).threshold_cents - subtotal_cents
  );
}

export function hasFreeSoda(lines: { id: string }[]): boolean {
  return lines.some((l) => FREE_SODA_IDS.includes(l.id));
}

/**
 * Server enforcement: returns the order lines with the free-soda
 * line for this fulfillment appended exactly once when the food
 * subtotal qualifies, and without any free line when it does not
 * (e.g. items removed under the threshold, or fulfillment
 * switched). Any pre-existing free line is stripped first, so
 * the result is always 0 or 1 free lines and the subtotal is
 * never inflated by the promo itself.
 */
export function applyFreeSodaPromo(
  lines: OrderLine[],
  fulfillment: string,
  canSodaAvailable = true
): OrderLine[] {
  const base = lines.filter((l) => !FREE_SODA_IDS.includes(l.id));
  // Never promise soda the kitchen has marked sold out (or removed
  // from the menu): the ticket line would force a substitution or a
  // refusal at pickup.
  if (!canSodaAvailable) return base;
  const offer = freeSodaOffer(fulfillment);
  const subtotal = base.reduce((s, l) => s + l.line_total_cents, 0);
  if (subtotal < offer.threshold_cents) return base;
  return [
    ...base,
    {
      id: offer.id,
      name: offer.name,
      qty: 1,
      unit_price_cents: 0,
      line_total_cents: 0,
    },
  ];
}
