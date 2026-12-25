import Storefront from "@/components/Storefront";
import { getDbMenu } from "@/lib/menuDb";
import { getFeeSettings } from "@/lib/fees";
import { stripeTestMode } from "@/lib/stripe";

// The server tells the storefront whether the site is in TEST MODE
// (no STRIPE_SECRET_KEY configured) so the banner can be shown, and
// loads the menu (database menu when the admin tables exist, else the
// built-in menu from lib/menu). It also passes the Service Fee /
// Free Delivery settings so the checkout preview can show the same
// totals the server will charge (checkout re-computes them anyway;
// these reads fail soft to OFF).
export const dynamic = "force-dynamic";

export const metadata = {
  title: "Menu & Order Online — Madinah Market",
  description:
    "Order halal kabobs, shawarma, gyros and more online from Madinah Market in Aurora, CO — pickup or delivery. Platters from $11.99, sandwiches from $8.99.",
  openGraph: {
    title: "Menu & Order Online — Madinah Market",
    description:
      "100% halal kabobs, shawarma and gyros in Aurora, CO. Order pickup or delivery online — platters from $11.99.",
    url: "https://www.denverhalal.com/menu",
    images: ["/logo.png"],
  },
};

export default async function MenuPage() {
  const testMode = stripeTestMode();
  const [menu, fees] = await Promise.all([getDbMenu(), getFeeSettings()]);
  return (
    <Storefront testMode={testMode} menu={menu.items} categories={menu.categories} fees={fees} />
  );
}
