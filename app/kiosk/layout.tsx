import type { Metadata } from "next";
import type { ReactNode } from "react";

// The kiosk gets its OWN web app manifest (start_url /kiosk, scope
// /kiosk) so "Add to Home Screen" from the kiosk page installs an icon
// that opens the KIOSK full-screen — the root layout's manifest points
// at the storefront homepage, which is what a Home Screen icon would
// otherwise launch. Segment metadata overrides the root manifest for
// everything under /kiosk only; the storefront PWA is untouched.
export const metadata: Metadata = {
  title: "Madinah Kiosk",
  manifest: "/kiosk.webmanifest",
};

export default function KioskLayout({ children }: { children: ReactNode }) {
  return children;
}
