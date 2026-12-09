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

    enum CodingKeys: String, CodingKey {
        case id, name, description, category, number, image
        case priceCents = "price_cents"
        case optionGroups = "option_groups"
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
