export const GIFT_DESIGNS = [
  { id: "madinah-food", label: "Madinah Food", emoji: "🍽️", bg: "#14532d", fg: "#fff7e6" },
  { id: "thank-you", label: "Thank You", emoji: "🌷", bg: "#7f1d1d", fg: "#fff7e6" },
  { id: "happy-birthday", label: "Happy Birthday", emoji: "🎈", bg: "#1e3a8a", fg: "#eff6ff" },
  { id: "congratulations", label: "Congratulations", emoji: "🎉", bg: "#581c87", fg: "#faf5ff" },
  { id: "i-love-you", label: "I Love You", emoji: "❤️", bg: "#831843", fg: "#fdf2f8" },
  { id: "happy-holidays", label: "Happy Holidays", emoji: "🎄", bg: "#134e4a", fg: "#f0fdfa" },
] as const;
export type GiftDesign = (typeof GIFT_DESIGNS)[number]["id"];
export const designOf = (id: string) => GIFT_DESIGNS.find((d) => d.id === id) ?? GIFT_DESIGNS[0];
