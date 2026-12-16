import type { MetadataRoute } from "next";
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/", disallow: ["/admin", "/kitchen", "/kiosk", "/api"] },
    sitemap: "https://www.denverhalal.com/sitemap.xml",
  };
}
