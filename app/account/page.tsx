import AccountPanel from "@/components/AccountPanel";

export const metadata = {
  title: "My Account — Madinah Market",
  description: "Log in to Madinah Market for faster checkout and your order history.",
  openGraph: {
    title: "My Account — Madinah Market",
    description: "Log in for faster checkout, order history and Madinah Rewards points.",
    url: "https://www.denverhalal.com/account",
    images: ["/logo.png"],
  },
};

export default function AccountPage() {
  return <AccountPanel />;
}
