import type { Metadata } from "next";
import Kiosk from "@/components/Kiosk";
import { getDbMenu } from "@/lib/menuDb";
import { getDishPhotos, getUnavailableIds, HERO_PHOTO_ID } from "@/lib/admin";
import { getFeeSettings } from "@/lib/fees";
import { isSquareConfigured } from "@/lib/square";
import "./kiosk.css";

// Kiosk mode (2026-11-28) — the counter self-order panel for the iPad
// in the Square stand. Server side: the SAME menu source as the
// storefront (database menu when present, built-in menu otherwise),
// the admin dish-photo overrides, the sold-out list and the Service
// Fee settings for the bag preview (the order route re-computes every
// number server-side before saving). Always fresh — a sold-out flip
// or a menu edit in Admin shows on the kiosk on its next load.
export const dynamic = "force-dynamic";

// The kiosk is a store device screen, not a public page — keep it
// out of search engines.
export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

// Signature dishes for the attract screen rotation, best first.
const ATTRACT_IDS = [
  "sultani-kabob",
  "kobideh-kabob",
  "combo-platter",
  "lamb-gyro-rice",
  "chicken-tikka-kabob",
  "lamb-shank",
];

export default async function KioskPage() {
  const [menu, photos, unavailableIds, fees, squareConfigured] =
    await Promise.all([
      getDbMenu(),
      getDishPhotos(),
      getUnavailableIds(),
      getFeeSettings(),
      // Card-only mode label: true once Square is fully configured
      // (token + location + paired Terminal). Fail-soft false — the
      // order route makes the same check when the order is placed.
      isSquareConfigured(),
    ]);
  const byId = Object.fromEntries(menu.items.map((m) => [m.id, m]));
  const photoOf = (id: string) => {
    const item = byId[id];
    return item ? (photos[id] ?? item.image) : undefined;
  };
  const attractPhotos: string[] = [];
  const hero = photos[HERO_PHOTO_ID];
  if (hero) attractPhotos.push(hero);
  for (const id of ATTRACT_IDS) {
    const src = photoOf(id);
    if (src && !attractPhotos.includes(src)) attractPhotos.push(src);
    if (attractPhotos.length >= 6) break;
  }
  if (attractPhotos.length === 0) {
    const first = menu.items.find((m) => m.image);
    if (first) attractPhotos.push(first.image);
  }
  return (
    <Kiosk
      menu={menu.items}
      categories={menu.categories}
      photos={photos}
      attractPhotos={attractPhotos}
      unavailableIds={[...unavailableIds]}
      serviceFee={fees.service_fee}
      squareConfigured={squareConfigured}
    />
  );
}
