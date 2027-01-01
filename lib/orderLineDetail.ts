// Admin order-detail display helper (Sami, 2026-12-30): an order line
// shows only the main name with its menu number — e.g.
// "3 × #9 Kobideh Kabob" — then the customer's options and note
// (rendered by the caller, unchanged). No description detail line:
// Sami asked for it to be deleted the same day it was added.
//
// Display only: this never touches prices, order logic or stored
// items_json, so website / iOS app / kiosk orders all read the same
// in Admin, including orders placed before this change. The menu
// number comes from the live menu Admin already loads
// (state.menu.items); a line whose id is not a menu dish (free-soda
// promo lines, gift lines) keeps its stored name as-is.

export interface OrderLineMenuItem {
  id: string;
  number?: string;
  name: string;
}

export interface OrderLineLike {
  id: string;
  name: string;
  qty: number;
}

export function orderLineTitle(
  line: OrderLineLike,
  menuItems: OrderLineMenuItem[]
): string {
  const item =
    menuItems.find((m) => m.id === line.id) ??
    menuItems.find(
      (m) => m.name.trim().toLowerCase() === line.name.trim().toLowerCase()
    );
  return `${line.qty} × ${item?.number ? `${item.number} ` : ""}${line.name}`;
}

// Sami, 2026-12-31: Family Meal orders must show what is inside the
// meal in the kitchen, on the printed ticket and on Fresh KDS —
// "Family Meal Deal" alone does not tell the kitchen what to make.
// Soda choice still shows as the customer's option; when no soda
// choice was picked, the included Bottle Coca-Cola is named here.
const FAMILY_MEAL_DETAIL: Record<string, string> = {
  "family-meal-deal":
    "Serves 4-5: Rice, 8 Kobideh Kabob, 4 Chicken Kabob, French Fries, Salad, 4 Pita Bread, 4 Bottle Coca-Cola",
  "family-meal-deal-large":
    "Serves 8-10: Rice, 16 Kobideh Kabob, 8 Chicken Kabob, French Fries, Salad, 8 Pita Bread, 8 Bottle Coca-Cola",
  "family-meal-deal-lamb":
    "Serves 4-5: Rice, 4 Lamb Shank, French Fries, Salad, 4 Pita Bread, 4 Bottle Coca-Cola",
  "family-meal-deal-lamb-large":
    "Serves 8-9: Rice, 8 Lamb Shank, French Fries, Salad, 8 Pita Bread, 8 Bottle Coca-Cola",
};

export function familyMealDetail(line: {
  id?: string;
  name: string;
  qty?: number;
  options?: { name: string }[];
}): string | null {
  const detail = line.id ? FAMILY_MEAL_DETAIL[line.id] : undefined;
  if (!detail) return null;
  const sodaPicked = (line.options ?? []).some((o) =>
    /coca-cola|diet coke/i.test(o.name)
  );
  const one = sodaPicked
    ? detail.replace(/, \d+ Bottle Coca-Cola$/, "")
    : detail;
  // Audit 2026-12-31: 2+ family meals must not read as one meal.
  const qty = Math.max(1, Math.floor(line.qty ?? 1));
  return qty > 1 ? `EACH of ${qty}: ${one}` : one;
}
