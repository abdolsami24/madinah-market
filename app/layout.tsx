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
  title: "Madinah Market — Halal Restaurant & Kabobs in Aurora, Denver CO",
  description:
    "Madinah Market — Aurora, Colorado · 100% halal. Fire-grilled kabobs, fresh bread and saffron rice. Order pickup or delivery online. 3126 S Parker Rd, Aurora, CO. Call 720-763-0786.",
  metadataBase: new URL("https://www.denverhalal.com"),
  // Sami, 2026-12-31 SEO fix: canonical (denverhalal.com is the main
  // site, not the taqwaacenter.com duplicate) + search keywords.
  alternates: { canonical: "https://www.denverhalal.com" },
  keywords: [
    "halal restaurant Aurora", "halal food Denver", "halal kabob Aurora CO",
    "Madinah Market", "kobideh kabob", "lamb shank", "sultani kabob",
    "chicken tikka kabob", "lamb gyro", "Afghan food Denver",
    "Persian food Aurora", "Middle Eastern restaurant Aurora",
    "halal delivery Aurora", "order halal food online",
  ],
  openGraph: {
    title: "Madinah Market — Halal Restaurant & Kabobs in Aurora, Denver CO",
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
        {/* Sami, 2026-12-31 SEO fix: Restaurant structured data so
            Google shows hours, menu, phone and location in search. */}
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify({
              "@context": "https://schema.org",
              "@type": "Restaurant",
              name: "Madinah Market",
              alternateName: "Madinah Bakery & Kabob",
              url: "https://www.denverhalal.com",
              telephone: "+1-720-763-0786",
              servesCuisine: ["Halal", "Turkish", "Afghan", "Persian", "Middle Eastern"],
              priceRange: "$",
              address: {
                "@type": "PostalAddress",
                streetAddress: "3126 S Parker Rd",
                addressLocality: "Aurora",
                addressRegion: "CO",
                postalCode: "80014",
                addressCountry: "US",
              },
              openingHoursSpecification: [
                { "@type": "OpeningHoursSpecification", dayOfWeek: ["Monday", "Tuesday", "Wednesday", "Thursday"], opens: "10:00", closes: "19:50" },
                { "@type": "OpeningHoursSpecification", dayOfWeek: ["Friday", "Saturday"], opens: "10:00", closes: "20:00" },
                { "@type": "OpeningHoursSpecification", dayOfWeek: "Sunday", opens: "10:00", closes: "19:00" },
              ],
              hasMenu: "https://www.denverhalal.com/menu",
              acceptsReservations: "False",
            }),
          }}
        />
        <TopNav />
        {children}
        <ServiceWorkerRegister />
        <Analytics />
      </body>
    </html>
  );
}
