import SwiftUI

struct ContentView: View {
    @StateObject private var cart = Cart()
    @StateObject private var session = Session()

    var body: some View {
        TabView {
            NavigationStack {
                MenuView().navigationTitle("Denver Halal")
            }
            .tabItem { Label("Menu", systemImage: "fork.knife") }

            NavigationStack { CheckoutView() }
                .tabItem { Label("Bag", systemImage: "bag") }
                .badge(cart.count)

            NavigationStack { AccountView() }
                .tabItem { Label("Account", systemImage: "person.crop.circle") }
        }
        .environmentObject(cart)
        .environmentObject(session)
    }
}
