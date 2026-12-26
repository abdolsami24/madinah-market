import Link from "next/link";
import { getDbMenu } from "@/lib/menuDb";
import { getDishPhotos, listPromotions, getUnavailableIds } from "@/lib/admin";
import { formatCents } from "@/lib/menu";
import { displayDrinkLabel } from "@/lib/drinkLabel";

// Deals: the active promotions managed from /admin.
export const dynamic = "force-dynamic";

export const metadata = {
  title: "Deals — Madinah Market",
  description: "Current deals and promotions at Madinah Market, Aurora, CO.",
  openGraph: {
    title: "Deals — Madinah Market",
    description: "Current deals and promotions at Madinah Market, Aurora, CO — platters from $11.99.",
    url: "https://www.denverhalal.com/deals",
    images: ["/logo.png"],
  },
};

export default async function DealsPage() {
  const [menu, photos, promos, unavailable] = await Promise.all([
    getDbMenu(),
    getDishPhotos(),
    listPromotions(true),
    getUnavailableIds(),
  ]);
  const freeSodaAvailable =
    menu.items.some((m) => m.id === "can-soda") && !unavailable.has("can-soda");
  const byId = Object.fromEntries(menu.items.map((m) => [m.id, m]));

  return (
    <main className="wrap">
      <h2 className="category-title">🎁 Deals &amp; promotions</h2>
      {freeSodaAvailable && (
      <div className="promo-box big">
        <div className="promo-text">
          <strong>🥤 FREE can soda, every day</strong>
          <span>
            Pickup: every $50 of food gets 2 FREE can soda — $100 gets 4,
            $150 gets 6. Delivery: every $100 of food gets 3 FREE can soda
            — $200 gets 6, $300 gets 9. Food total before tax and tip.
            Added free at checkout — it will show on your receipt.
          </span>
          <span>
            🎉 New account? Your first paid order with $10 or more of
            food (pickup or delivery) gets a Welcome 1 FREE Can Soda —
            one time only, on top of the offers above. Create an
            account, order $10+, and it will show on your ticket.
          </span>
          <span className="promo-dish">
            <Link href="/menu">Order and earn it →</Link>
          </span>
        </div>
      </div>
      )}
      {promos.length === 0 ? (
        <div className="panel">
          <p>
            Our everyday prices are hard to beat, too:
            platters from $11.99 and sandwiches from $8.99.
          </p>
          <p>
            <Link href="/menu">Browse the full menu →</Link>
          </p>
        </div>
      ) : (
        promos.map((p) => {
          const dish = p.item_id ? byId[p.item_id] : null;
          return (
            <div className="promo-box big" key={p.id}>
              {dish && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={photos[dish.id] ?? dish.image} alt={dish.name} />
              )}
              <div className="promo-text">
                <strong>🎁 {displayDrinkLabel(p.title)}</strong>
                {p.body && <span>{displayDrinkLabel(p.body)}</span>}
                {dish && (
                  <span className="promo-dish">
                    {dish.name} · {formatCents(dish.price_cents)} ·{" "}
                    <Link href="/menu">Order it →</Link>
                  </span>
                )}
              </div>
            </div>
          );
        })
      )}
      <p className="home-more">
        ⭐ Signed-in customers also earn loyalty points on every paid order
        (50 points = $2.00 off once you spend $100 in a month; points expire
        after 12 months) —{" "}
        <Link href="/rewards">see how Rewards work →</Link>
      </p>
    </main>
  );
}
