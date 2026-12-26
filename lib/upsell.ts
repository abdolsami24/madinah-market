// "Complete your meal" upsell (Sami, 2026-12-24): one quiet row in
// the bag suggesting a drink / side the customer may have forgotten.
// Prices and names always come from the live menu passed in — never
// hardcoded here — and unavailable items are hidden.

import type { MenuItem, SelectedOption } from "./menu";

export interface UpsellCartLine {
  id: string;
  options: SelectedOption[];
}

const DRINK_IDS = ["can-soda", "bottle-soda"] as const;
const SIDE_IDS = ["veggie-samosa-3", "pita-bread"] as const;

/** Short bag labels; the menu item itself keeps its full name. */
const LABELS: Record<string, string> = {
  "can-soda": "Can Soda",
  "bottle-soda": "Bottle Soda",
  "veggie-samosa-3": "3 Samosa",
  "pita-bread": "Pita Bread",
};

export function upsellLabel(item: MenuItem): string {
  return LABELS[item.id] ?? item.name;
}

const DRINK_OPTION = /soda|coke|coca-cola|cola|water|yogurt drink|red bull|monster/i;

/**
 * Which upsell items to show for this bag, in display order.
 * - Empty bag, or a Meal Deal already in the bag → nothing (the
 *   customer already has pita + Coke coming).
 * - Bag already has a drink → sides only.
 * - Bag already has samosa (and no drink) → drinks only.
 * - Otherwise drinks + sides, minus anything already in the bag.
 */
export function completeMealItems(
  menu: MenuItem[],
  cart: UpsellCartLine[],
  unavailable: ReadonlySet<string>,
  freeSodaEarned = false
): MenuItem[] {
  if (cart.length === 0) return [];

  const byId = new Map(menu.map((m) => [m.id, m]));
  const optionText = cart.flatMap((l) =>
    l.options.map((o) => `${o.group} ${o.name}`)
  );

  const hasMealDeal =
    optionText.some((t) => /meal deal/i.test(t)) ||
    cart.some((l) => l.id.startsWith("family-meal-deal"));
  if (hasMealDeal) return [];

  const hasDrink =
    cart.some((l) => byId.get(l.id)?.category === "Drinks") ||
    optionText.some((t) => DRINK_OPTION.test(t));
  const hasSamosa =
    cart.some((l) => l.id === "veggie-samosa-3" || l.id === "veggie-samosa-10") ||
    optionText.some((t) => /samosa/i.test(t));
  const inBag = new Set(cart.map((l) => l.id));

  const hasPita = inBag.has("pita-bread") || optionText.some((t) => /pita/i.test(t));
  const ids: readonly string[] = hasDrink || freeSodaEarned
    ? SIDE_IDS
    : hasSamosa
      ? DRINK_IDS
      : [...DRINK_IDS, ...SIDE_IDS];

  return ids
    .filter((id) => !inBag.has(id) && !unavailable.has(id) && !(id === "pita-bread" && hasPita) && !(id === "veggie-samosa-3" && hasSamosa))
    .map((id) => byId.get(id))
    .filter((m): m is MenuItem => !!m);
}
