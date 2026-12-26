import SwiftUI

// Dish options sheet: Meal Deal group FIRST (owner rule), single groups
// are pick-one, others multi-select. Prices display-only; server re-prices.
struct DishView: View {
    let item: MenuItem
    @EnvironmentObject var cart: Cart
    @Environment(\.dismiss) var dismiss
    @State private var selected: Set<String> = [] // "group\u{1}name"
    @State private var qty = 1
    @State private var instructions = ""

    private var groups: [OptionGroup] {
        let all = item.optionGroups ?? []
        return all.filter { $0.name.lowercased().hasPrefix("meal deal") }
             + all.filter { !$0.name.lowercased().hasPrefix("meal deal") }
    }
    private func key(_ g: OptionGroup, _ c: OptionChoice) -> String { g.name + "\u{1}" + c.name }
    private var chosen: [SelectedOption] {
        groups.flatMap { g in
            g.choices.filter { selected.contains(key(g, $0)) }
                .map { SelectedOption(group: g.name, name: $0.name, deltaCents: $0.priceDeltaCents) }
        }
    }
    private var unitCents: Int { item.priceCents + chosen.reduce(0) { $0 + $1.deltaCents } }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    AsyncImage(url: item.imageURL) { phase in
                        switch phase {
                        case .success(let image):
                            image.resizable().scaledToFill()
                        default:
                            ZStack {
                                Theme.cream
                                Image(systemName: "fork.knife")
                                    .font(.largeTitle)
                                    .foregroundStyle(Theme.terracotta)
                            }
                        }
                    }
                    .frame(height: 200)
                    .frame(maxWidth: .infinity)
                    .clipped()
                    .clipShape(RoundedRectangle(cornerRadius: 16))
                    .listRowInsets(EdgeInsets())
                    HStack {
                        Text(item.name).font(.title3).bold()
                        Spacer()
                        Text(item.priceText).font(.title3).bold()
                            .foregroundStyle(Theme.terracotta)
                    }
                    if let d = item.description, !d.isEmpty {
                        Text(d.displayDrinkLabel).foregroundStyle(.secondary)
                    }
                    HStack {
                        Text("Quantity")
                        Spacer()
                        Stepper("\(qty)", value: $qty, in: 1...20).labelsHidden()
                        Text("\(qty)").font(.headline)
                    }
                }
                ForEach(groups, id: \.name) { group in
                    Section(group.name) {
                        ForEach(group.choices, id: \.name) { choice in
                            Button {
                                let k = key(group, choice)
                                if selected.contains(k) { selected.remove(k) }
                                else {
                                    if group.single == true {
                                        selected = selected.filter { !$0.hasPrefix(group.name + "\u{1}") }
                                    }
                                    selected.insert(k)
                                }
                            } label: {
                                HStack {
                                    Image(systemName: selected.contains(key(group, choice))
                                          ? "checkmark.circle.fill" : "circle")
                                        .foregroundStyle(selected.contains(key(group, choice))
                                                         ? Theme.terracotta : .secondary)
                                    Text(choice.name.displayDrinkLabel).foregroundStyle(.primary)
                                    Spacer()
                                    if choice.hidePrice != true && choice.priceDeltaCents != 0 {
                                        Text("+\(centsText(choice.priceDeltaCents))")
                                            .foregroundStyle(.secondary)
                                    }
                                }
                            }
                        }
                    }
                }
                Section("Special instructions") {
                    TextField("Anything we should know?", text: $instructions)
                }
            }
            .navigationTitle(item.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
            .safeAreaInset(edge: .bottom) {
                Button {
                    cart.add(CartLine(itemID: item.id, name: item.name, qty: qty,
                                      unitCents: unitCents, options: chosen,
                                      instructions: instructions.trimmingCharacters(in: .whitespaces)))
                    dismiss()
                } label: {
                    Text(item.soldOut == true ? "Sold out" : "Add to bag · \(centsText(unitCents * qty))")
                        .font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .disabled(item.soldOut == true)
                .buttonStyle(.borderedProminent)
                .padding()
                .background(.bar)
            }
        }
    }
}
