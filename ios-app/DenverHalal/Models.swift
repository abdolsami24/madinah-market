import Foundation

// Mirrors GET https://www.denverhalal.com/api/app/menu
// (same database menu as the website; prices are display-only here,
// checkout always re-prices server-side).

struct MenuResponse: Decodable {
    let categories: [String]
    let items: [MenuItem]
}

struct MenuItem: Decodable, Identifiable {
    let id: String
    let name: String
    let description: String?
    let priceCents: Int
    let category: String
    let number: String?
    let image: String?
    let optionGroups: [OptionGroup]?
    let soldOut: Bool?

    enum CodingKeys: String, CodingKey {
        case id, name, description, category, number, image
        case priceCents = "price_cents"
        case optionGroups = "option_groups"
        case soldOut = "sold_out"
    }

    var priceText: String {
        String(format: "$%.2f", Double(priceCents) / 100.0)
    }

    var imageURL: URL? {
        guard let image else { return nil }
        return URL(string: image)
    }
}

struct OptionGroup: Decodable {
    let name: String
    let single: Bool?
    let choices: [OptionChoice]
}

struct OptionChoice: Decodable {
    let name: String
    let priceDeltaCents: Int
    let hidePrice: Bool?

    enum CodingKeys: String, CodingKey {
        case name
        case priceDeltaCents = "price_delta_cents"
        case hidePrice = "hide_price"
    }
}

// Display-only drink wording (mirrors lib/drinkLabel.ts): the 16.9 oz
// Coca-Cola / Diet Coke in Meal Deals and Family Meal Deals is a
// BOTTLE. Stored option names are the checkout identity and never
// change; only what the customer reads is relabeled.
extension String {
    var displayDrinkLabel: String {
        var s = self
        let rules: [(String, String)] = [
            ("Coca-Cola\\s*\\(Regular\\)\\s*,\\s*16\\.9\\s*fl\\.?\\s*oz", "Bottle Coca-Cola (16.9 fl. oz)"),
            ("Diet Coke\\s*,\\s*16\\.9\\s*fl\\.?\\s*oz", "Bottle Diet Coke (16.9 fl. oz)"),
            ("(\\d+\\s+)Coca-Cola\\s*\\(16\\.9\\s*fl\\.?\\s*oz\\)", "$1Bottle Coca-Cola (16.9 fl. oz)"),
            ("(\\d+\\s*×\\s*)Coca-Cola\\s*\\(Regular\\)", "$1Bottle Coca-Cola"),
            ("(\\d+\\s*×\\s*)Diet Coke", "$1Bottle Diet Coke"),
        ]
        for (pattern, template) in rules {
            s = s.replacingOccurrences(of: pattern, with: template,
                                       options: [.regularExpression, .caseInsensitive])
        }
        return s
    }
}
