import type { Metadata } from "next";
import type { ReactNode } from "react";

// The admin panel gets its OWN web app manifest (start_url /admin,
// scope /admin) so "Add to Home Screen" / Install from the admin page
// installs a "Madinah Admin" icon that opens the PANEL directly — the
// root layout's manifest points at the storefront homepage, which is
// what a Home Screen icon would otherwise launch. Segment metadata
// overrides the root manifest for everything under /admin only; the
// storefront PWA is untouched. (Same pattern as /kiosk.)
export const metadata: Metadata = {
  title: "Madinah Admin",
  manifest: "/admin.webmanifest",
};

export default function AdminLayout({ children }: { children: ReactNode }) {
  return children;
}
