// Display-only drink wording (Sami, 2026-12-25): the 16.9 fl. oz
// Coca-Cola / Diet Coke in Meal Deals and Family Meal Deals is a
// BOTTLE, but the stored option name does not say so, and staff could
// not tell bottle from can on an order. Stored option names are the
// identity checkout validates against the database menu, so they must
// NOT change — this relabels only what people read (menu popup, bag,
// kitchen, admin, ticket, email, history), for old orders too.
// Can Soda / Bottle Soda / Bottle of Water already say what they are
// and pass through untouched.
export function displayDrinkLabel(text: string): string {
  return text
    // Meal Deal: "… + Coca-Cola (Regular), 16.9 fl. oz"
    .replace(
      /Coca-Cola\s*\(Regular\)\s*,\s*16\.9\s*fl\.?\s*oz/gi,
      "Bottle Coca-Cola (16.9 fl. oz)"
    )
    .replace(/Diet Coke\s*,\s*16\.9\s*fl\.?\s*oz/gi, "Bottle Diet Coke (16.9 fl. oz)")
    // Family Meal description: "& 4 Coca-Cola (16.9 fl. oz)"
    .replace(
      /(\d+\s+)Coca-Cola\s*\(16\.9\s*fl\.?\s*oz\)/gi,
      "$1Bottle Coca-Cola (16.9 fl. oz)"
    )
    // Family Meal soda choice: "4 × Coca-Cola (Regular) + 4 × Diet Coke"
    // (the dish description fixes these as the same 16.9 oz bottles).
    .replace(/(\d+\s*×\s*)Coca-Cola\s*\(Regular\)/gi, "$1Bottle Coca-Cola")
    .replace(/(\d+\s*×\s*)Diet Coke/gi, "$1Bottle Diet Coke");
}
