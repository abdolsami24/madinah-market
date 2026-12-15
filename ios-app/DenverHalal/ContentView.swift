import SwiftUI

struct ContentView: View {
    @StateObject private var cart = Cart()
    @StateObject private var session = Session()
    @State private var selectedTab = 0

    var body: some View {
        TabView(selection: $selectedTab) {
            NavigationStack {
                HomeView(selectedTab: $selectedTab).navigationTitle("Denver Halal")
            }
            .tabItem { Label("Home", systemImage: "house") }
            .tag(0)

            NavigationStack {
                MenuView().navigationTitle("Menu")
            }
            .tabItem { Label("Menu", systemImage: "fork.knife") }
            .tag(1)

            NavigationStack { CheckoutView(selectedTab: $selectedTab) }
                .tabItem { Label("Bag", systemImage: "bag") }
                .badge(cart.count)
                .tag(2)

            NavigationStack {
                TrackView().navigationTitle("Track order")
            }
            .tabItem { Label("Track", systemImage: "location.circle") }
            .tag(3)

            NavigationStack { AccountView() }
                .tabItem { Label("Account", systemImage: "person.crop.circle") }
                .tag(4)
        }
        .tint(Theme.terracotta)
        .environmentObject(cart)
        .environmentObject(session)
    }
}
