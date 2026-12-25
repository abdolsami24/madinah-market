import GiftCard from "@/components/GiftCard";
export const dynamic = "force-dynamic";
export const metadata = { title: "Gift Cards — Madinah Market", description: "Send a Madinah Market eGift card by email." };
export default function GiftCardPage() {
  return <main className="wrap"><h2 className="category-title">🎁 eGift Cards</h2><GiftCard /></main>;
}
