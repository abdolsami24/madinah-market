import SwiftUI

// Home page like the website: hero, headline, start-order, hours/phone.
struct HomeView: View {
    @Binding var selectedTab: Int

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                LogoHeader()

                AsyncImage(url: URL(string: "https://www.denverhalal.com/_next/image?url=%2Fimages%2Fsultani-kabob.jpg&w=828&q=75")) { phase in
                    if let image = phase.image {
                        image.resizable().scaledToFill()
                    } else {
                        Theme.card
                    }
                }
                .frame(maxWidth: .infinity)
                .frame(height: 240)
                .clipShape(RoundedRectangle(cornerRadius: 20))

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
            .padding()
        }
        .background(Theme.background)
    }
}
