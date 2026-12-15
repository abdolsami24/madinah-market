import Foundation

struct SelectedOption: Equatable {
    let group: String
    let name: String
    let deltaCents: Int
}

struct CartLine: Identifiable, Equatable {
    let id = UUID()
    let itemID: String
    let name: String
    var qty: Int
    let unitCents: Int // base + options, display only (server re-prices)
    let options: [SelectedOption]
    let instructions: String
    var lineCents: Int { unitCents * qty }
    var signature: String {
        itemID + options.map { $0.group + ":" + $0.name }.sorted().joined(separator: "|") + instructions
    }
}

@MainActor
final class Cart: ObservableObject {
    @Published var lines: [CartLine] = []
    var subtotalCents: Int { lines.reduce(0) { $0 + $1.lineCents } }
    var count: Int { lines.reduce(0) { $0 + $1.qty } }

    func add(_ line: CartLine) {
        if let i = lines.firstIndex(where: { $0.signature == line.signature }) {
            lines[i].qty += line.qty
        } else { lines.append(line) }
    }
    func remove(_ line: CartLine) { lines.removeAll { $0.id == line.id } }
    func setQty(_ line: CartLine, _ qty: Int) {
        guard let i = lines.firstIndex(where: { $0.id == line.id }) else { return }
        if qty < 1 { lines.remove(at: i) } else { lines[i].qty = qty }
    }
    func clear() { lines = [] }

    var apiItems: [[String: Any]] {
        lines.map { line in
            var dict: [String: Any] = ["id": line.itemID, "qty": line.qty]
            if !line.options.isEmpty {
                dict["options"] = line.options.map { ["group": $0.group, "name": $0.name] }
            }
            if !line.instructions.isEmpty { dict["instructions"] = line.instructions }
            return dict
        }
    }
}
