import SwiftUI

// Website pages in the app: Deals, Rewards, Visit.
struct DealsView: View {
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text("🎁 Deals & promotions").font(.title2).bold()
                card("Free Delivery — order $79.99 or more",
                     "Order $79.99 or more and your delivery is on us — fresh kabobs, zero delivery fee!")
                card("FREE can soda, every day",
                     "Pickup: every $50 of food gets 2 FREE can soda ($100 gets 4). Delivery: every $100 gets 3 FREE ($200 gets 6). New account: first paid order $10+ of food gets a Welcome 1 FREE Can Soda, one time only. Added free — it will show on your ticket.")
                card("Meal Deal",
                     "Add a Meal Deal to most platters — pita bread + Bottle Coca-Cola. Sandwich Meal Deals come with French fries + Bottle Coca-Cola.")
                card("Loyalty points",
                     "Signed-in customers earn loyalty points on every paid order.")
            }
            .padding()
        }
        .background(Theme.background)
        .navigationTitle("Deals")
    }

    private func card(_ title: String, _ text: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.headline).foregroundStyle(Theme.ink)
            Text(text).font(.subheadline).foregroundStyle(.secondary)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.card)
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }
}

struct RewardsView: View {
    @EnvironmentObject private var session: Session
    @Binding var selectedTab: Int

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text("⭐ Madinah Rewards").font(.title2).bold()
                if session.isSignedIn {
                    Text("You have \(session.pointsBalance ?? 0) points")
                        .font(.title3).bold().foregroundStyle(Theme.deepGreen)
                } else {
                    Button("Sign in for rewards") { selectedTab = 4 }
                        .font(.headline).foregroundStyle(Theme.terracotta)
                }
                Text("How it works").font(.headline)
                bullet("Earn 1 point for every $2 you pay on an order (paid orders only).")
                bullet("50 points = $2.00 off — use whole 50-point blocks at checkout; the discount comes off before tax.")
                bullet("Spend $100 in a month to unlock your points. Points collect from your very first order.")
                bullet("Points expire 12 months after the day you earn them.")
                bullet("Points are for signed-in customers — guest orders don't earn points.")
            }
            .padding()
        }
        .background(Theme.background)
        .navigationTitle("Rewards")
    }

    private func bullet(_ text: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Text("•").foregroundStyle(Theme.terracotta)
            Text(text).font(.subheadline).foregroundStyle(Theme.ink)
        }
    }
}

struct VisitView: View {
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text("Visit us").font(.title2).bold()
                Text("Madinah Bakery & Kabob\nAurora, Colorado · 100% halal")
                    .foregroundStyle(.secondary)
                Label("3126 S Parker Rd, Aurora, CO 80014", systemImage: "mappin.circle.fill")
                Link(destination: URL(string: "https://maps.apple.com/?q=3126+S+Parker+Rd+Aurora+CO+80014")!) {
                    Text("Get directions →").foregroundStyle(Theme.terracotta).bold()
                }
                Link(destination: URL(string: "tel:+17207630786")!) {
                    Label("720-763-0786", systemImage: "phone.fill")
                        .foregroundStyle(Theme.terracotta)
                }
                Text("Opening hours").font(.headline)
                hoursRow("Monday – Saturday", "Pickup 10:00 AM – 7:45 PM", "Delivery 10:00 AM – 7:30 PM")
                hoursRow("Sunday", "Pickup 10:00 AM – 6:45 PM", "Delivery 10:00 AM – 6:30 PM")
            }
            .padding()
        }
        .background(Theme.background)
        .navigationTitle("Visit")
    }

    private func hoursRow(_ day: String, _ pickup: String, _ delivery: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(day).font(.subheadline).bold()
            Text(pickup).font(.subheadline).foregroundStyle(.secondary)
            Text(delivery).font(.subheadline).foregroundStyle(.secondary)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.card)
        .clipShape(RoundedRectangle(cornerRadius: 14))
    }
}
