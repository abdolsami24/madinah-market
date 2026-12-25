import GiftCard from "@/components/GiftCard";
export const dynamic = "force-dynamic";
export const metadata = {
  title: "Gift Cards — Madinah Market",
  description:
    "Send a Madinah Market eGift card by email. No expiry — use it at checkout on denverhalal.com or at the in-store kiosk (app code entry coming soon).",
  openGraph: {
    title: "Gift Cards — Madinah Market",
    description:
      "Send halal kabobs to a friend: Madinah Market eGift cards by email, no expiry, redeemable on the website or in-store kiosk.",
    url: "https://www.denverhalal.com/gift-card",
    images: ["/logo.png"],
  },
  twitter: {
    card: "summary_large_image",
    title: "Gift Cards — Madinah Market",
    description:
      "Send a Madinah Market eGift card by email — no expiry, use on the website or in-store kiosk.",
    images: ["/logo.png"],
  },
};
export default function GiftCardPage() {
  return <main className="wrap"><h2 className="category-title">🎁 eGift Cards</h2><GiftCard /></main>;
}
