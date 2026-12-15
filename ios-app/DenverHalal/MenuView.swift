import SwiftUI

struct MenuView: View {
    @StateObject private var model = MenuViewModel()
    @State private var selectedItem: MenuItem?

    var body: some View {
        Group {
            if model.isLoading && model.items.isEmpty {
                ProgressView("Loading menu…")
            } else if let errorText = model.errorText, model.items.isEmpty {
                VStack(spacing: 12) {
                    Text(errorText)
                        .multilineTextAlignment(.center)
                    Button("Try Again") {
                        Task { await model.load() }
                    }
                }
                .padding()
            } else {
                List {
                    ForEach(model.categories, id: \.self) { category in
                        Section(category) {
                            ForEach(model.items(in: category)) { item in
                                Button { selectedItem = item } label: {
                                    MenuItemRow(item: item)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
                .listStyle(.insetGrouped)
                .refreshable { await model.load() }
            }
        }
        .task { await model.load() }
        .sheet(item: $selectedItem) { item in DishView(item: item) }
    }
}

struct MenuItemRow: View {
    let item: MenuItem

    var body: some View {
        HStack(spacing: 12) {
            AsyncImage(url: item.imageURL) { phase in
                switch phase {
                case .success(let image):
                    image.resizable().scaledToFill()
                default:
                    Color.gray.opacity(0.15)
                }
            }
            .frame(width: 64, height: 64)
            .clipShape(RoundedRectangle(cornerRadius: 8))

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(item.name).font(.headline)
                    if let number = item.number {
                        Text(number).font(.caption).foregroundStyle(.secondary)
                    }
                }
                if let description = item.description, !description.isEmpty {
                    Text(description)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
                if let groups = item.optionGroups, !groups.isEmpty {
                    Text(groups.map(\.name).joined(separator: " · "))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }

            Spacer()

            Text(item.priceText).font(.headline)
        }
        .padding(.vertical, 4)
    }
}
