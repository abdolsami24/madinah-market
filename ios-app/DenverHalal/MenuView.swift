import SwiftUI

struct MenuView: View {
    @StateObject private var model = MenuViewModel()
    @State private var selectedItem: MenuItem?
    @State private var selectedCategory: String?

    var body: some View {
        Group {
            if model.isLoading && model.items.isEmpty {
                ProgressView("Loading menu…")
            } else if let errorText = model.errorText, model.items.isEmpty {
                VStack(spacing: 12) {
                    Text(errorText).multilineTextAlignment(.center)
                    Button("Try Again") { Task { await model.load() } }
                        .buttonStyle(.borderedProminent)
                }
                .padding()
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 14, pinnedViews: [.sectionHeaders]) {
                            LogoHeader()
                                .padding(.horizontal)
                                .padding(.top, 8)

                            Section {
                                ForEach(model.categories, id: \.self) { category in
                                    VStack(alignment: .leading, spacing: 10) {
                                        Text(category)
                                            .font(.title3).bold()
                                            .foregroundStyle(Theme.deepGreen)
                                        ForEach(model.items(in: category)) { item in
                                            Button { selectedItem = item } label: {
                                                MenuItemRow(item: item)
                                            }
                                            .buttonStyle(.plain)
                                        }
                                    }
                                    .id(category)
                                    .padding(.horizontal)
                                }
                            } header: {
                                categoryChips(proxy: proxy)
                            }
                        }
                        .padding(.bottom, 20)
                    }
                    .background(Theme.background)
                    .refreshable { await model.load() }
                }
            }
        }
        .task { await model.load() }
        .sheet(item: $selectedItem) { item in DishView(item: item) }
    }

    private func categoryChips(proxy: ScrollViewProxy) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(model.categories, id: \.self) { category in
                    Button(category) {
                        selectedCategory = category
                        withAnimation { proxy.scrollTo(category, anchor: .top) }
                    }
                    .font(.subheadline).bold()
                    .padding(.horizontal, 14).padding(.vertical, 8)
                    .background(selectedCategory == category ? Theme.terracotta : Theme.card)
                    .foregroundStyle(selectedCategory == category ? .white : Theme.ink)
                    .clipShape(Capsule())
                    .shadow(color: .black.opacity(0.06), radius: 3, y: 1)
                }
            }
            .padding(.horizontal)
            .padding(.vertical, 8)
        }
        .background(Theme.background.opacity(0.96))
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
                    ZStack {
                        Theme.cream
                        Image(systemName: "fork.knife")
                            .foregroundStyle(Theme.terracotta)
                    }
                }
            }
            .frame(width: 88, height: 88)
            .clipShape(RoundedRectangle(cornerRadius: 14))

            VStack(alignment: .leading, spacing: 4) {
                Text(item.name)
                    .font(.headline)
                    .multilineTextAlignment(.leading)
                if let description = item.description, !description.isEmpty {
                    Text(description)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }
                Text(item.priceText)
                    .font(.headline)
                    .foregroundStyle(Theme.terracotta)
            }

            Spacer()

            Image(systemName: "plus.circle.fill")
                .font(.title2)
                .foregroundStyle(Theme.terracotta)
        }
        .padding(12)
        .background(Theme.card)
        .clipShape(RoundedRectangle(cornerRadius: 18))
        .shadow(color: .black.opacity(0.06), radius: 6, y: 2)
    }
}
