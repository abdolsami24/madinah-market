// Client-side cart shape shared by the storefront, the top nav (item
// count badge) and the account page's "order again". The cart is an
// ARRAY of lines: the same dish with different options or instructions
// is a separate line. Prices are display-only here — the server
// recomputes everything at checkout from its own menu data.

import type { SelectedOption } from "./menuOptions";
import { optionsSignature } from "./menuOptions";

export const CART_KEY = "madinah_bakery_cart_v1";
export const CART_EVENT = "mb-cart-changed";

export interface CartLine {
  id: string;
  qty: number;
  options: SelectedOption[];
  instructions: string;
}

export function lineKey(line: CartLine): string {
  return `${line.id}||${optionsSignature(line.options)}||${line.instructions}`;
}

export function loadCart(): CartLine[] {
  try {
    const raw = localStorage.getItem(CART_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as CartLine[];
    if (!Array.isArray(parsed)) return [];
    const merged = new Map<string, CartLine>();
    for (const l of parsed) {
      if (!l || typeof l.id !== "string" || !l.id || !(Number(l.qty) > 0)) continue;
      const line: CartLine = {
        id: l.id,
        qty: Math.min(Math.floor(Number(l.qty)) || 1, 50),
        // Malformed stored options (old version / tampered storage)
        // must not crash the storefront render.
        options: Array.isArray(l.options)
          ? l.options
              .filter(
                (o) =>
                  o &&
                  typeof o.group === "string" &&
                  typeof o.name === "string"
              )
              .map((o) => ({
                group: o.group,
                name: o.name,
                price_delta_cents: Number.isFinite(Number(o.price_delta_cents))
                  ? Math.max(0, Math.floor(Number(o.price_delta_cents)))
                  : 0,
              }))
          : [],
        instructions:
          typeof l.instructions === "string" ? l.instructions.slice(0, 200) : "",
      };
      const key = lineKey(line);
      const existing = merged.get(key);
      if (existing) existing.qty = Math.min(existing.qty + line.qty, 50);
      else merged.set(key, line);
    }
    return [...merged.values()];
  } catch {
    return [];
  }
}

export function saveCart(lines: CartLine[]) {
  try {
    localStorage.setItem(CART_KEY, JSON.stringify(lines));
  } catch {
    /* ignore */
  }
  notifyCartChanged();
}

export function clearCart() {
  try {
    localStorage.removeItem(CART_KEY);
  } catch {
    /* ignore */
  }
  notifyCartChanged();
}

export function notifyCartChanged() {
  try {
    window.dispatchEvent(new Event(CART_EVENT));
  } catch {
    /* ignore */
  }
}

export function cartItemCount(lines: CartLine[]): number {
  return lines.reduce((s, l) => s + l.qty, 0);
}
