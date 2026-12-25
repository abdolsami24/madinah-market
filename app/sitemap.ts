import type { MetadataRoute } from "next";
export default function sitemap(): MetadataRoute.Sitemap {
  const base = "https://www.denverhalal.com";
  return ["", "/menu", "/deals", "/rewards", "/gift-card", "/visit", "/privacy", "/terms"].map((p) => ({
    url: base + p,
    changeFrequency: "weekly" as const,
    priority: p === "" ? 1 : 0.8,
  }));
}
