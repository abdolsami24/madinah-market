import SwiftUI

struct ContentView: View {
    @StateObject private var cart = Cart()
    @StateObject private var session = Session()
    @State private var selectedTab = 0

    var body: some View {
        TabView(selection: $selectedTab) {
            NavigationStack {
                MenuView().navigationTitle("Denver Halal")
            }
            .tabItem { Label("Menu", systemImage: "fork.knife") }
            .tag(0)

            NavigationStack { CheckoutView(selectedTab: $selectedTab) }
                .tabItem { Label("Bag", systemImage: "bag") }
                .badge(cart.count)
                .tag(1)

            NavigationStack { AccountView() }
                .tabItem { Label("Account", systemImage: "person.crop.circle") }
                .tag(2)
        }
        .tint(Theme.terracotta)
        .environmentObject(cart)
        .environmentObject(session)
    }
}
