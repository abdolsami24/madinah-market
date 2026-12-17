import type { Metadata, Viewport } from "next";
import { Fraunces, Inter } from "next/font/google";
import "./globals.css";
import ServiceWorkerRegister from "@/components/ServiceWorkerRegister";
import TopNav from "@/components/TopNav";
import { Analytics } from "@vercel/analytics/next";

// Lovable look port (2026-11-28): Fraunces for storefront display
// headings, Inter for body/prices. Exposed as CSS variables that
// app/globals.css references (var(--font-display) / var(--font-body)).
const fraunces = Fraunces({
  subsets: ["latin"],
  weight: ["500", "600", "700", "800"],
  variable: "--font-display",
});
const inter = Inter({
  subsets: ["latin"],
  variable: "--font-body",
});

export const metadata: Metadata = {
  title: "Madinah Market — Halal Kabobs in Aurora, CO",
  description:
    "Madinah Market — Aurora, Colorado · 100% halal. Fire-grilled kabobs, fresh bread and saffron rice. Order pickup or delivery online. 3126 S Parker Rd, Aurora, CO. Call 720-763-0786.",
  metadataBase: new URL("https://www.denverhalal.com"),
  openGraph: {
    title: "Madinah Market — Halal Kabobs in Aurora, CO",
    description: "100% halal. Fire-grilled kabobs, fresh bread and saffron rice. Order pickup or delivery online.",
    url: "https://www.denverhalal.com",
    siteName: "Madinah Market",
    images: ["/logo.png"],
    type: "website",
  },
  twitter: { card: "summary_large_image", images: ["/logo.png"] },
  manifest: "/manifest.webmanifest",
  icons: {
    icon: "/icons/icon-192.png",
    apple: "/icons/icon-192.png",
  },
};

export const viewport: Viewport = {
  themeColor: "#B85C38",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${fraunces.variable} ${inter.variable}`}>
      <body>
        <TopNav />
        {children}
        <ServiceWorkerRegister />
        <Analytics />
      </body>
    </html>
  );
}
