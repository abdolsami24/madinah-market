"use client";

// Free can soda bag banner (Sami, 2026-12-24; stacking
// 2026-12-26): pickup every $50 food = 2 FREE can soda
// ($100 = 4, $150 = 6…), delivery every $100 = 3 FREE
// ($200 = 6, $300 = 9…). Website bag panel/step + kiosk bag
// (pickup), directly above the "Complete your meal" suggestions
// that help reach the next step. Quiet well under, progress push
// near the first/next step, earned at/over a step (with a push
// to the next stack when close). Display only: the server
// re-checks subtotal + fulfillment and adds the free line itself
// at checkout (lib/promo.ts). Never blocks checkout. Callers
// hide this entirely when can soda is sold out.

import { formatCents } from "@/lib/menu";
import {
  freeSodaNearNext,
  freeSodaOffer,
  freeSodaQty,
  freeSodaRemainingCents,
  freeSodaState,
} from "@/lib/promo";

export default function FreeSodaPromo({
  subtotalCents,
  fulfillment = "pickup",
}: {
  subtotalCents: number;
  fulfillment?: string;
}) {
  if (subtotalCents <= 0) return null;
  const offer = freeSodaOffer(fulfillment);
  const state = freeSodaState(subtotalCents, fulfillment);
  const earnedQty = freeSodaQty(subtotalCents, fulfillment);
  const nearNext = freeSodaNearNext(subtotalCents, fulfillment);
  const remaining = formatCents(
    freeSodaRemainingCents(subtotalCents, fulfillment)
  );
  // Progress within the current step segment toward the next one.
  const pct = Math.min(
    100,
    Math.round(((subtotalCents % offer.step_cents) / offer.step_cents) * 100)
  );
  const step = formatCents(offer.step_cents).replace(/\.00$/, "");
  const showBar = state === "near" || (state === "earned" && nearNext);
  return (
    <div
      className={`free-soda-promo ${state}`}
      role="status"
      aria-label="Free soda offer"
    >
      <div className="free-soda-promo-text">
        {state === "earned" ? (
          nearNext ? (
            <>
              🎉 <strong>You got {earnedQty} FREE can soda!</strong>
              <span>
                {" "}
                Add {remaining} more, get {offer.qty} more —{" "}
                {earnedQty + offer.qty} FREE total!
              </span>
            </>
          ) : (
            <>
              🎉 <strong>You got {earnedQty} FREE can soda!</strong>
              <span> Added free — it will show on your receipt.</span>
            </>
          )
        ) : state === "near" ? (
          <>
            🥤{" "}
            <strong>
              Add {remaining} more, get {offer.qty} FREE can soda!
            </strong>
          </>
        ) : fulfillment === "delivery" ? (
          <>
            🥤 Every {step} on delivery, get {offer.qty} FREE can soda!
          </>
        ) : (
          <>🥤 Every {step} on pickup, get {offer.qty} FREE can soda!</>
        )}
      </div>
      {showBar && (
        <div className="free-soda-promo-bar" aria-hidden="true">
          <div
            className="free-soda-promo-fill"
            style={{ width: `${pct}%` }}
          />
        </div>
      )}
    </div>
  );
}
