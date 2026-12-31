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
