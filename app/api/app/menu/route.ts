import { NextResponse } from "next/server";
import { getDbMenu } from "@/lib/menuDb";
import { getDishPhotos, getUnavailableIds } from "@/lib/admin";

// Native-app menu feed (iOS Stage 0). Same database menu the website uses —
// categories, items, option groups and sold-out state — with absolute image
// URLs so the app can load dish photos directly. Read-only; prices here are
// display only, checkout always re-prices server-side.
export const dynamic = "force-dynamic";

const SITE = process.env.NEXT_PUBLIC_SITE_URL || "https://www.denverhalal.com";

export async function GET() {
  const [menu, photos, unavailable] = await Promise.all([
    getDbMenu(),
    getDishPhotos(),
    getUnavailableIds(),
  ]);
  const items = menu.items.map((item) => {
    // Admin-uploaded photo wins, exactly like the website storefront
    // (dishPhotos[item.id] ?? item.image) — e.g. real brand drink photos.
    const photo = photos[item.id] ?? item.image;
    return {
      ...item,
      // Sold-out state (additive: older app builds ignore it, newer
      // builds can badge/disable instead of failing at checkout).
      sold_out: unavailable.has(item.id),
      // Same website photos, resized small (14 KB vs ~500 KB) so the app
      // menu loads fast instead of showing placeholders.
      image: photo
        ? photo.startsWith("/")
          ? `${SITE}/_next/image?url=${encodeURIComponent(photo)}&w=384&q=75`
          : photo
        : photo,
    };
  });
  return NextResponse.json(
    { categories: menu.categories, items, unavailable: [...unavailable] },
    { headers: { "Cache-Control": "public, max-age=60" } },
  );
}
