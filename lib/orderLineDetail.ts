// Admin order-detail display helper (Sami, 2026-12-30): an order line
// must show the complete detail, not just the dish name — e.g.
// "3 × #9 Kobideh Kabob" plus "Two skewers of seasoned ground beef
// kabob over rice. With salad and French fries.", then the customer's
// options and note (rendered by the caller, unchanged).
//
// Display only: this never touches prices, order logic or stored
// items_json, so website / iOS app / kiosk orders all read the same
// in Admin, including orders placed before this change. The menu
// number and description come from the live menu Admin already loads
// (state.menu.items); a line whose id is not a menu dish (free-soda
// promo lines, gift lines) keeps its stored name with no detail line.

export interface OrderLineMenuItem {
  id: string;
  number?: string;
  name: string;
  description: string;
  category: string;
}

export interface OrderLineLike {
  id: string;
  name: string;
  qty: number;
}

// Rice platters are served with salad and French fries (Sami's plate:
// rice, salad, fries). Their stored descriptions mention only the
// rice, so Admin adds the rest of the plate. #13's description
// already says it, so it is not repeated (checked below).
const RICE_PLATTER_IDS = new Set([
  "combo-platter", // #5
  "chicken-shawarma-rice", // #6
  "lamb-gyro-rice", // #7
  "chicken-biryani", // #8
  "kobideh-kabob", // #9
  "chicken-tikka-kabob", // #11
  "lamb-shank", // #12
  "sultani-kabob", // #13
  "falafel-platter", // #14
  "fry-fish-rice", // #15
]);

export function orderLineDetail(
  line: OrderLineLike,
  menuItems: OrderLineMenuItem[]
): { title: string; included: string | null } {
  const item =
    menuItems.find((m) => m.id === line.id) ??
    menuItems.find(
      (m) => m.name.trim().toLowerCase() === line.name.trim().toLowerCase()
    );
  const title = `${line.qty} × ${item?.number ? `${item.number} ` : ""}${line.name}`;
  if (!item) return { title, included: null };

  let included = (item.description ?? "").trim();
  if (
    RICE_PLATTER_IDS.has(item.id) &&
    !/salad/i.test(included)
  ) {
    included = included
      ? `${included.replace(/\.*$/, ".")} With salad and French fries.`
      : "Rice, salad and French fries.";
  }
  return { title, included: included || null };
}
