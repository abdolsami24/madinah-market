import RewardsPanel from "@/components/RewardsPanel";

export const metadata = {
  title: "Rewards — Madinah Market",
  description:
    "Madinah Rewards: earn 1 point per $2 on paid orders; 50 points = $2.00 off once you spend $100 in a month. Points expire after 12 months. Signed-in customers only.",
  openGraph: {
    title: "Rewards — Madinah Market",
    description: "Earn 1 point per $2; 50 points = $2.00 off. Points unlock at $100 of paid orders in a month and expire after 12 months.",
    url: "https://www.denverhalal.com/rewards",
    images: ["/logo.png"],
  },
};

export default function RewardsPage() {
  return <RewardsPanel />;
}
