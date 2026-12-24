// Order source (owner's rule, 2026-12-23): every new order records
// where it came from — iOS app, Android app, website, or kiosk — so
// Admin, the printed ticket and Reports can tell them apart.
// Stored as orders.source (see supabase/order-source-schema.sql);
// NULL on orders placed before tracking existed ("Unknown").
// Pure helpers (no server-only imports) so browser components, API
// routes and the printer share the same labels.

export type OrderSource = "ios" | "android" | "website" | "kiosk";

export const ORDER_SOURCES: OrderSource[] = [
  "ios",
  "android",
  "website",
  "kiosk",
];

/** Human label: "iOS app" / "Android app" / "Website" / "Kiosk" /
 *  "Unknown" for old orders with no recorded source. */
export function orderSourceLabel(source: string | null | undefined): string {
  switch (source) {
    case "ios":
      return "iOS app";
    case "android":
      return "Android app";
    case "website":
      return "Website";
    case "kiosk":
      return "Kiosk";
    default:
      return "Unknown";
  }
}

/** Website checkout also serves the Android shell app, which appends
 *  "DenverHalalApp/1.0" to its WebView user-agent
 *  (denver-halal-app MainActivity) — that is how Android orders are
 *  told apart from plain website orders, no app rebuild needed. */
export function websiteOrderSource(
  userAgent: string | null | undefined
): OrderSource {
  return userAgent && userAgent.includes("DenverHalalApp")
    ? "android"
    : "website";
}
