import { NextResponse } from "next/server";
import { getDbMenu } from "@/lib/menuDb";

// Native-app menu feed (iOS Stage 0). Same database menu the website uses —
// categories, items, option groups and sold-out state — with absolute image
// URLs so the app can load dish photos directly. Read-only; prices here are
// display only, checkout always re-prices server-side.
export const dynamic = "force-dynamic";

const SITE = process.env.NEXT_PUBLIC_SITE_URL || "https://www.denverhalal.com";

export async function GET() {
  const menu = await getDbMenu();
  const items = menu.items.map((item) => ({
    ...item,
    image: item.image ? `${SITE}${item.image}` : item.image,
  }));
  return NextResponse.json(
    { categories: menu.categories, items },
    { headers: { "Cache-Control": "public, max-age=60" } },
  );
}
