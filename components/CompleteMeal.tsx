"use client";

// "Complete your meal" — one quiet upsell row in the bag (website +
// kiosk). One tap adds the item and the total updates; ignoring it
// costs no extra step. Which items show is decided by
// lib/upsell.ts from the live menu + bag contents.

import { formatCents, type MenuItem } from "@/lib/menu";
import { upsellLabel } from "@/lib/upsell";

export default function CompleteMeal({
  items,
  photoOf,
  onAdd,
}: {
  items: MenuItem[];
  photoOf: (item: MenuItem) => string;
  onAdd: (item: MenuItem) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div className="complete-meal" aria-label="Complete your meal">
      <h4 className="complete-meal-title">Complete your meal</h4>
      <div className="complete-meal-row">
        {items.map((item) => (
          <div className="complete-meal-item" key={item.id}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={photoOf(item)} alt="" />
            <span className="complete-meal-name">{upsellLabel(item)}</span>
            <span className="complete-meal-price">
              {formatCents(item.price_cents)}
            </span>
            <button
              type="button"
              className="complete-meal-add"
              onClick={() => onAdd(item)}
              aria-label={`Add ${upsellLabel(item)}`}
            >
              + Add
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
