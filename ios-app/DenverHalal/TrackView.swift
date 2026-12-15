import SwiftUI

// Track order like the website: order number + phone used at checkout.
struct TrackView: View {
    @State private var orderID = ""
    @State private var phone = ""
    @State private var result: TrackOrder?
    @State private var message: String?
    @State private var isLoading = false

    var body: some View {
        Form {
            Section("Your order") {
                TextField("Order number (e.g. 338)", text: $orderID)
                    .keyboardType(.numberPad)
                TextField("Phone used at checkout", text: $phone)
                    .keyboardType(.phonePad)
                Button(isLoading ? "Checking…" : "Track order") {
                    Task { await track() }
                }
                .disabled(isLoading || orderID.isEmpty || phone.isEmpty)
            }
            if let message {
                Section { Text(message).foregroundStyle(.secondary) }
            }
            if let result {
                Section("Order #\(result.id)") {
                    LabeledContent("Status", value: result.statusText)
                    LabeledContent("Payment", value: result.paymentStatus ?? "—")
                    LabeledContent("How", value: (result.fulfillment ?? "pickup").capitalized)
                    if let total = result.totalCents {
                        LabeledContent("Total", value: String(format: "$%.2f", Double(total) / 100))
                    }
                    if let urlText = result.deliveryTrackingUrl,
                       let url = URL(string: urlText) {
                        Link("Live delivery map", destination: url)
                    }
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.background)
    }

    private func track() async {
        isLoading = true
        message = nil
        result = nil
        defer { isLoading = false }
        guard let id = Int(orderID.filter(\.isNumber)) else {
            message = "Enter your order number."
            return
        }
        var req = URLRequest(url: URL(string: "https://www.denverhalal.com/api/track-order")!)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(
            withJSONObject: ["order_id": id, "phone": phone])
        do {
            let (data, _) = try await URLSession.shared.data(for: req)
            let decoded = try JSONDecoder().decode(TrackResponse.self, from: data)
            if decoded.found, let order = decoded.order {
                result = order
            } else {
                message = "Order not found — check the order number and phone."
            }
        } catch {
            message = "Could not check right now. Try again."
        }
    }
}

struct TrackResponse: Decodable {
    let found: Bool
    let order: TrackOrder?
}

struct TrackOrder: Decodable {
    let id: Int
    let totalCents: Int?
    let fulfillment: String?
    let paymentStatus: String?
    let kitchenStatus: String?
    let deliveryStatus: String?
    let deliveryTrackingUrl: String?

    enum CodingKeys: String, CodingKey {
        case id, fulfillment
        case totalCents = "total_cents"
        case paymentStatus = "payment_status"
        case kitchenStatus = "kitchen_status"
        case deliveryStatus = "delivery_status"
        case deliveryTrackingUrl = "delivery_tracking_url"
    }

    var statusText: String {
        if let deliveryStatus, !deliveryStatus.isEmpty {
            return deliveryStatus.replacingOccurrences(of: "_", with: " ").capitalized
        }
        switch kitchenStatus {
        case "ready": return "Ready"
        case "completed": return "Completed"
        case "accepted", "preparing": return "Preparing"
        default: return "Received"
        }
    }
}
