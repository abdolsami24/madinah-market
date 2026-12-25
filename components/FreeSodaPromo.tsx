"use client";

// Free can soda bag banner (Sami, 2026-12-24): pickup $50+ =
// 2 FREE can soda, delivery $100+ = 3 FREE can soda. Website bag
// panel/step + kiosk bag (pickup), directly above the "Complete
// your meal" suggestions that help reach the threshold. Quiet
// well under, progress push near, earned at/over. Display only:
// the server re-checks subtotal + fulfillment and adds the free
// line itself at checkout (lib/promo.ts). Never blocks checkout.

import { formatCents } from "@/lib/menu";
import {
  freeSodaOffer,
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
  const pct = Math.min(
    100,
    Math.round((subtotalCents / offer.threshold_cents) * 100)
  );
  const threshold = formatCents(offer.threshold_cents).replace(/\.00$/, "");
  return (
    <div
      className={`free-soda-promo ${state}`}
      role="status"
      aria-label="Free soda offer"
    >
      <div className="free-soda-promo-text">
        {state === "earned" ? (
          <>
            🎉 <strong>You got {offer.qty} FREE can soda!</strong>
            <span> Added free — it will show on your receipt.</span>
          </>
        ) : state === "near" ? (
          <>
            🥤{" "}
            <strong>
              Add {formatCents(freeSodaRemainingCents(subtotalCents, fulfillment))}{" "}
              more, get {offer.qty} FREE can soda!
            </strong>
          </>
        ) : fulfillment === "delivery" ? (
          <>🥤 Spend {threshold} on delivery, get {offer.qty} FREE can soda!</>
        ) : (
          <>🥤 Spend {threshold} on pickup, get {offer.qty} FREE can soda!</>
        )}
      </div>
      {state !== "quiet" && (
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
