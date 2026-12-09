import Foundation

@MainActor
final class MenuViewModel: ObservableObject {
    @Published var categories: [String] = []
    @Published var items: [MenuItem] = []
    @Published var isLoading = false
    @Published var errorText: String?

    private let menuURL = URL(string: "https://www.denverhalal.com/api/app/menu")!

    func items(in category: String) -> [MenuItem] {
        items.filter { $0.category == category }
    }

    func load() async {
        isLoading = true
        errorText = nil
        defer { isLoading = false }
        do {
            let (data, _) = try await URLSession.shared.data(from: menuURL)
            let decoded = try JSONDecoder().decode(MenuResponse.self, from: data)
            categories = decoded.categories
            items = decoded.items
        } catch {
            errorText = "Could not load the menu. Check your connection and try again."
        }
    }
}
