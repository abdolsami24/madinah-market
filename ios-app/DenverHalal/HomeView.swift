import SwiftUI

// Home page like the website: hero, promotion, rewards sign-in,
// guest favorites, popular right now, hours/phone/address.
struct HomeView: View {
    @Binding var selectedTab: Int
    @EnvironmentObject private var session: Session
    @StateObject private var model = MenuViewModel()
    @State private var selectedItem: MenuItem?

    private let favoriteIDs = ["combo-platter", "lamb-gyro-rice", "kobideh-kabob", "sultani-kabob"]
    private let popularIDs = ["chicken-shawarma-rice", "chicken-tikka-kabob", "lamb-shank", "hot-steak-kobideh"]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                LogoHeader()
                hero
                headline
                NavigationLink { DealsView() } label: { promotionCard }
                NavigationLink { RewardsView(selectedTab: $selectedTab) } label: { rewardsCard }
                dishSection("Guest favorites", ids: favoriteIDs)
                dishSection("Popular right now", ids: popularIDs)
                NavigationLink { VisitView() } label: { infoCard }
            }
            .padding()
        }
        .background(Theme.background)
        .task { if model.items.isEmpty { await model.load() } }
        .sheet(item: $selectedItem) { item in DishView(item: item) }
    }

    private var hero: some View {
        AsyncImage(url: URL(string: "https://www.denverhalal.com/hero-madinah.jpg")) { phase in
            if let image = phase.image {
                image.resizable().scaledToFit()
            } else {
                Theme.card
            }
        }
        .frame(maxWidth: .infinity)
        .aspectRatio(16 / 9, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: 20))
    }

    private var headline: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Aurora, Colorado · 100% Halal")
                .font(.caption).bold()
                .padding(.horizontal, 10).padding(.vertical, 5)
                .background(Theme.deepGreen.opacity(0.12))
                .foregroundStyle(Theme.deepGreen)
                .clipShape(Capsule())
            Text("Fire-grilled kabobs, fresh bread and saffron rice.")
                .font(.largeTitle).bold()
                .foregroundStyle(Theme.ink)
            Text("Order online for pickup or delivery. Made to order in our kitchen on South Parker Road.")
                .foregroundStyle(.secondary)
            Button {
                selectedTab = 1
            } label: {
                Text("Start your order →")
                    .font(.headline)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 14)
                    .background(Theme.terracotta)
                    .foregroundStyle(.white)
                    .clipShape(Capsule())
            }
        }
    }

    private var promotionCard: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("Promotion", systemImage: "tag.fill")
                .font(.headline).foregroundStyle(Theme.terracotta)
            Text("Free delivery on orders $79.99 or more")
                .font(.title3).bold().foregroundStyle(Theme.ink)
            Text("Add a Meal Deal to most platters — pita bread + Bottle Coca-Cola. Sandwich Meal Deals come with French fries + Bottle Coca-Cola.")
                .font(.subheadline).foregroundStyle(.secondary)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.card)
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }

    private var rewardsCard: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("Rewards", systemImage: "star.fill")
                .font(.headline).foregroundStyle(Theme.deepGreen)
            if session.isSignedIn {
                Text("You have \(session.pointsBalance ?? 0) points")
                    .font(.title3).bold().foregroundStyle(Theme.ink)
                Text("Earn 1 point for every $2. 50 points = $2 off.")
                    .font(.subheadline).foregroundStyle(.secondary)
            } else {
                Text("Sign in and your points add up on every paid order.")
                    .font(.title3).bold().foregroundStyle(Theme.ink)
                Text("Earn 1 point for every $2. 50 points = $2 off.")
                    .font(.subheadline).foregroundStyle(.secondary)
                Text("Sign in for rewards →")
                    .font(.headline)
                    .foregroundStyle(Theme.terracotta)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.card)
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }

    private func dishSection(_ title: String, ids: [String]) -> some View {
        let dishes = ids.compactMap { id in model.items.first { $0.id == id } }
        return VStack(alignment: .leading, spacing: 10) {
            Text(title)
                .font(.title3).bold()
                .foregroundStyle(Theme.deepGreen)
            if dishes.isEmpty {
                Text("Loading…").foregroundStyle(.secondary)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 12) {
                        ForEach(dishes) { dish in
                            Button { selectedItem = dish } label: {
                                VStack(alignment: .leading, spacing: 6) {
                                    AsyncImage(url: dish.imageURL) { phase in
                                        if let image = phase.image {
                                            image.resizable().scaledToFill()
                                        } else {
                                            Theme.card
                                        }
                                    }
                                    .frame(width: 150, height: 110)
                                    .clipShape(RoundedRectangle(cornerRadius: 14))
                                    Text(dish.name)
                                        .font(.subheadline).bold()
                                        .foregroundStyle(Theme.ink)
                                        .lineLimit(2)
                                        .multilineTextAlignment(.leading)
                                    Text(dish.priceText)
                                        .font(.subheadline).bold()
                                        .foregroundStyle(Theme.terracotta)
                                }
                                .frame(width: 150, alignment: .leading)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
        }
    }

    private var infoCard: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("3126 S Parker Rd, Aurora, CO 80014", systemImage: "mappin.circle.fill")
            Link(destination: URL(string: "tel:+17207630786")!) {
                Label("720-763-0786", systemImage: "phone.fill")
                    .foregroundStyle(Theme.terracotta)
            }
            Label("Pickup Mon–Sat 10:00 AM – 7:45 PM · Sun 10:00 AM – 6:45 PM",
                  systemImage: "clock.fill")
            Label("100% Halal · Fire-Grilled Daily · Family Owned in Aurora",
                  systemImage: "checkmark.seal.fill")
        }
        .font(.subheadline)
        .foregroundStyle(Theme.ink)
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.card)
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }
}
