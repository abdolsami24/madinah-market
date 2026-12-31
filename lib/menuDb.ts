// Database menu (admin-extensible) with the static lib/menu.ts as the
// fallback. If the menu tables are missing, empty, or unreachable, the
// site uses the built-in menu exactly as before — adding the tables only
// ADDS the admin's new categories and items on top of the same data
// (the SQL seeds the tables with the current menu).

import { getServiceClient } from "./supabase/server";
import { MENU, CATEGORIES, MENU_BY_ID, type MenuItem } from "./menu";
import {
  OPTION_GROUPS_BY_ID,
  normalizeMealDealForItem,
  sanitizeOptionGroups,
} from "./menuOptions";

export interface DbMenu {
  categories: string[];
  items: MenuItem[];
  fromDb: boolean;
}

export async function getDbMenu(): Promise<DbMenu> {
  try {
    const supabase = getServiceClient();
    const [cats, items] = await Promise.all([
      supabase.from("menu_categories").select("name, sort").order("sort", { ascending: true }),
      supabase.from("menu_items").select("*").order("sort", { ascending: true }),
    ]);
    if (cats.error || items.error || !items.data || items.data.length === 0) {
      return { categories: [...CATEGORIES], items: MENU.filter((i) => i.id !== "grilled-tomatoes"), fromDb: false };
    }
    // Corrupt rows (duplicate ids, missing name/category, negative or
    // non-integer price) must never reach display or checkout pricing
    // — fall back to the built-in menu whole rather than guess.
    const seenIds = new Set<string>();
    for (const row of items.data) {
      const id = row.id as string;
      const price = row.price_cents as number;
      if (
        !id || seenIds.has(id) ||
        typeof row.name !== "string" || !row.name ||
        typeof row.category !== "string" || !row.category ||
        !Number.isInteger(price) || price < 0
      ) {
        return { categories: [...CATEGORIES], items: MENU.filter((i) => i.id !== "grilled-tomatoes"), fromDb: false };
      }
      seenIds.add(id);
    }
    const categories =
      cats.data && cats.data.length > 0
        ? cats.data.map((c) => c.name as string)
        : [...CATEGORIES];
    // Any category used by an item but missing from the list still shows.
    for (const row of items.data) {
      if (!categories.includes(row.category as string)) {
        categories.push(row.category as string);
      }
    }
    return {
      categories,
      items: items.data.filter((row) => row.id !== "grilled-tomatoes").map((row) => ({
        id: row.id as string,
        name: row.name as string,
        // Sami, 2026-12-16: #13 Sultani is 2 beef kabob, one chicken
        // kabob, rice, salad and French fries — the stored DB text
        // omitted salad/fries, so force the correct description.
        description:
          row.id === "sultani-kabob"
            ? "Two beef kabob skewers and one chicken kabob skewer over rice, with salad and French fries."
            : ((row.description as string) ?? ""),
        // Sami, 2026-12-28: one price everywhere, even if the stored
        // DB price is older — Can Soda $1.69, Bottle Soda $2.49,
        // Bottle of Water $0.79.
        price_cents:
          row.id === "can-soda"
            ? 169
            : row.id === "bottle-soda"
              ? 249
              : row.id === "water-bottle"
                ? 79
                : (row.price_cents as number),
        category: row.category as string,
        number: (row.number as string | null) ?? undefined,
        image: `/images/${row.id as string}.jpg`,
        // Option groups live in the menu_items.option_groups jsonb column
        // (see supabase/admin-schema.sql). Rows without a valid value fall
        // back to the built-in groups for that dish, so admin edits can
        // never silently drop a dish's options.
        option_groups: normalizeMealDealForItem(
          row.id as string,
          sanitizeOptionGroups(row.option_groups) ??
            OPTION_GROUPS_BY_ID[row.id as string]
        ),
      })),
      fromDb: true,
    };
  } catch {
    return { categories: [...CATEGORIES], items: MENU.filter((i) => i.id !== "grilled-tomatoes"), fromDb: false };
  }
}

/** Trusted price source for checkout: DB menu when available. */
export async function getPricingMenuById(): Promise<Record<string, MenuItem>> {
  const db = await getDbMenu();
  if (!db.fromDb) return Object.fromEntries(Object.entries(MENU_BY_ID).filter(([id]) => id !== "grilled-tomatoes"));
  return Object.fromEntries(db.items.map((i) => [i.id, i]));
}
