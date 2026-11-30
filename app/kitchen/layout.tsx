import type { Metadata } from "next";
import type { ReactNode } from "react";

// The kitchen board gets its OWN web app manifest (start_url /kitchen,
// scope /kitchen) so "Add to Home Screen" / Install from the kitchen
// page installs a "Madinah Kitchen" icon that opens the BOARD directly
// — the root layout's manifest points at the storefront homepage,
// which is what a Home Screen icon would otherwise launch. Segment
// metadata overrides the root manifest for everything under /kitchen
// only; the storefront PWA is untouched. (Same pattern as /kiosk.)
export const metadata: Metadata = {
  title: "Madinah Kitchen",
  manifest: "/kitchen.webmanifest",
};

export default function KitchenLayout({ children }: { children: ReactNode }) {
  return children;
}
