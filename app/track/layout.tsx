import type { ReactNode } from "react";

// The track page itself is a client component, so its metadata lives
// here (title/description/OG for shared tracking links).
export const metadata = {
  title: "Track Your Order — Madinah Market",
  description:
    "Track your Madinah Market pickup or delivery order live. Enter your order number and the phone number you used at checkout.",
  openGraph: {
    title: "Track Your Order — Madinah Market",
    description:
      "Live status for your Madinah Market pickup or delivery order in Aurora, CO.",
    url: "https://www.denverhalal.com/track",
    images: ["/logo.png"],
  },
  robots: { index: false, follow: false },
};

export default function TrackLayout({ children }: { children: ReactNode }) {
  return children;
}
