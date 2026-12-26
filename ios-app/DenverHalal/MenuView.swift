import SwiftUI

struct MenuView: View {
    @StateObject private var model = MenuViewModel()
    @State private var selectedItem: MenuItem?
    @State private var selectedCategory: String?
    @State private var searchText = ""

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
                            infoBar
                                .padding(.horizontal)
                            TextField("Search dishes…", text: $searchText)
                                .textFieldStyle(.roundedBorder)
                                .padding(.horizontal)

                            Section {
                                ForEach(model.categories, id: \.self) { category in
                                    VStack(alignment: .leading, spacing: 10) {
                                        Text(category)
                                            .font(.title3).bold()
                                            .foregroundStyle(Theme.deepGreen)
                                        ForEach(model.items(in: category).filter { searchText.isEmpty || $0.name.localizedCaseInsensitiveContains(searchText) }) { item in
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

    // Phone, address and today's hours (Denver time), like the website.
    private var infoBar: some View {
        let now = Date()
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "America/Denver") ?? .current
        let weekday = cal.component(.weekday, from: now) // 1 = Sunday
        let minutes = cal.component(.hour, from: now) * 60 + cal.component(.minute, from: now)
        let closeMinutes = weekday == 1 ? 18 * 60 + 45 : 19 * 60 + 45
        let isOpen = minutes >= 10 * 60 && minutes < closeMinutes
        let hoursText = weekday == 1 ? "10:00 AM – 6:45 PM" : "10:00 AM – 7:45 PM"
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Circle()
                    .fill(isOpen ? Color.green : Color.red)
                    .frame(width: 8, height: 8)
                Text(isOpen ? "Open now · closes \(weekday == 1 ? "6:45 PM" : "7:45 PM")"
                            : "Closed · opens 10:00 AM")
                    .font(.subheadline).bold()
                    .foregroundStyle(Theme.deepGreen)
                Spacer()
                Link(destination: URL(string: "tel:+17207630786")!) {
                    Label("720-763-0786", systemImage: "phone.fill")
                        .font(.subheadline).bold()
                        .foregroundStyle(Theme.terracotta)
                }
            }
            Text("3126 S Parker Rd, Aurora, CO 80014 · Today \(hoursText)")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .padding(12)
        .background(Theme.card)
        .clipShape(RoundedRectangle(cornerRadius: 14))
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
                Text(item.number.map { "\($0) \(item.name)" } ?? item.name)
                    .font(.headline)
                    .multilineTextAlignment(.leading)
                if let description = item.description, !description.isEmpty {
                    Text(description.displayDrinkLabel)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }
                Text(item.soldOut == true ? "Sold out" : "from \(item.priceText)")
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
