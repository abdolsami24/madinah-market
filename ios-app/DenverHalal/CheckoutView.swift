import SwiftUI
import StripePaymentSheet

// Bag + checkout + Stripe PaymentSheet (Apple Pay + card).
// Server recomputes every cent; totals here are estimates until the
// server summary returns with the PaymentIntent.
struct CheckoutView: View {
    @EnvironmentObject var cart: Cart
    @EnvironmentObject var session: Session
    @Binding var selectedTab: Int

    @State private var fulfillment = "pickup"
    @State private var name = ""
    @State private var phone = ""
    @State private var address = ""
    @State private var note = ""
    @State private var tipPercent = 0
    @State private var customTip = ""
    @State private var scheduleLater = false
    @State private var pickupDate = Date().addingTimeInterval(3600)
    @State private var smsConsent = false
    @State private var usePoints = false
    @State private var quoteID: String?
    @State private var quoteExpiresAt: Date?
    @State private var deliveryCents: Int?
    @State private var message: String?
    @State private var busy = false
    // Double-tap guard for the whole place-order flow (busy only
    // turns on after the session/quote refresh, leaving a window
    // where two taps created two orders + PaymentIntents).
    @State private var placing = false
    // PaymentSheet completed but /api/app/confirm has not yet
    // succeeded: the card WAS charged, so Pay must retry confirm,
    // never create a second order/charge.
    @State private var paymentCompleted = false
    @State private var paymentSheet: PaymentSheet?
    @State private var pendingOrderID: Int?
    @State private var pendingIntentID: String?
    @State private var pointsToEarn = 0
    @State private var confirmedOrderID: Int?
    @State private var quoteTask: Task<Void, Never>?

    private var customTipCents: Int? {
        let text = customTip.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty, let value = Double(text), value.isFinite else { return nil }
        // Clamp in Double space first: Int(huge * 100) traps on
        // overflow (pasted "999999999999999999" / "inf").
        return Int((min(max(value, 0), 200) * 100).rounded())
    }
    private var tipCents: Int {
        if let customTipCents { return customTipCents }
        return cart.subtotalCents * tipPercent / 100
    }
    // Loyalty discount preview, mirroring the server (50 pts = $2
    // blocks, capped at the subtotal, only when unlocked) so the
    // estimate and the Pay button match what PaymentSheet charges.
    private var discountCents: Int {
        guard usePoints, session.pointsUnlocked,
              let balance = session.pointsBalance else { return 0 }
        return min(balance / 50, cart.subtotalCents / 200) * 200
    }
    private var taxCents: Int {
        Int((Double(cart.subtotalCents - discountCents) * 0.08).rounded())
    }
    private var estimateCents: Int {
        cart.subtotalCents - discountCents + taxCents + tipCents
            + (fulfillment == "delivery" ? (deliveryCents ?? 0) : 0)
    }


    // Closed-hours (Sami 2026-12-15): pickup Mon-Sat 10:00-19:45,
    // Sun 10:00-18:45 Denver. After close the banner shows and
    // Schedule (tomorrow) is preselected; server also blocks ASAP.
    private var denverNow: (weekday: Int, minutes: Int) {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "America/Denver")!
        let c = cal.dateComponents([.weekday, .hour, .minute], from: Date())
        return (c.weekday ?? 2, (c.hour ?? 12) * 60 + (c.minute ?? 0))
    }
    private var closedNow: Bool {
        let n = denverNow
        let close = n.weekday == 1 ? 18 * 60 + 45 : 19 * 60 + 45
        return n.minutes < 600 || n.minutes > close
    }

    var body: some View {
        Group {
            if let confirmedID = confirmedOrderID {
                VStack(spacing: 16) {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 64)).foregroundStyle(.green)
                    Text("Order #\(confirmedID) confirmed!")
                        .font(.title2).bold()
                    Text(fulfillment == "delivery"
                         ? "We are preparing your food for delivery."
                         : "We are preparing your food for pickup at 3126 S Parker Rd, Aurora.")
                        .multilineTextAlignment(.center)
                    if pointsToEarn > 0 { Text("You earned \(pointsToEarn) points.") }
                    Button("Done") { confirmedOrderID = nil; selectedTab = 1 }
                        .buttonStyle(.borderedProminent)
                }
                .padding()
            } else if cart.lines.isEmpty {
                Text("Your bag is empty.").foregroundStyle(.secondary)
            } else {
                checkoutForm
            }
        }
        .navigationTitle("Checkout")
        .task { await session.loadConfig(); await session.refreshAccount() }
        .onAppear {
            if closedNow && !scheduleLater {
                scheduleLater = true
                var cal = Calendar(identifier: .gregorian)
                cal.timeZone = TimeZone(identifier: "America/Denver")!
                var c = cal.dateComponents([.year, .month, .day], from: Date())
                c.hour = 10; c.minute = 0
                if let today10 = cal.date(from: c) {
                    pickupDate = denverNow.minutes > 600
                        ? today10.addingTimeInterval(24 * 3600) : today10
                }
            }
        }
    }

    private var checkoutForm: some View {
        Form {
            if closedNow && !scheduleLater {
                Section {
                    Text("Closed now — we open at 10:00 AM. Schedule your pickup for tomorrow below.")
                        .foregroundStyle(.red)
                }
            }
            Section("Bag") {
                ForEach(cart.lines) { line in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(line.name).font(.headline)
                            if !line.options.isEmpty {
                                Text(line.options.map { $0.name.displayDrinkLabel }.joined(separator: ", "))
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                            if !line.instructions.isEmpty {
                                Text(line.instructions).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Spacer()
                        Stepper("", value: Binding(
                            get: { line.qty },
                            set: { cart.setQty(line, $0) }), in: 0...20).labelsHidden()
                        Text("\(line.qty) · \(centsText(line.lineCents))")
                    }
                }
            }
            Section {
                Picker("How to get it", selection: $fulfillment) {
                    Text("Pickup").tag("pickup")
                    Text("Delivery").tag("delivery")
                }.pickerStyle(.segmented)
                .onChange(of: fulfillment) { _, _ in scheduleQuote() }
                if fulfillment == "pickup" {
                    Picker("When", selection: $scheduleLater) {
                        Text("ASAP").tag(false)
                        Text("Schedule").tag(true)
                    }.pickerStyle(.segmented)
                    if scheduleLater {
                        DatePicker("Pickup time", selection: $pickupDate,
                                   in: Date().addingTimeInterval(600)...Date().addingTimeInterval(36 * 3600))
                    }
                }
                TextField("Your name", text: $name)
                TextField("Phone", text: $phone).keyboardType(.phonePad)
                if fulfillment == "delivery" {
                    TextField("Delivery address", text: $address)
                        .onChange(of: address) { _, _ in
                            quoteID = nil; deliveryCents = nil; scheduleQuote()
                        }
                    if let deliveryCents {
                        Text("Delivery fee: \(centsText(deliveryCents))")
                            .foregroundStyle(Theme.deepGreen)
                    } else if address.count > 10 {
                        HStack(spacing: 8) {
                            ProgressView()
                            Text("Calculating delivery fee…")
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                TextField("Order note (optional)", text: $note)
            }
            Section("Tip") {
                Picker("Tip", selection: $tipPercent) {
                    Text("No tip").tag(0)
                    Text("10%").tag(10)
                    Text("15%").tag(15)
                    Text("20%").tag(20)
                }.pickerStyle(.segmented)
                .onChange(of: tipPercent) { _, _ in
                    if fulfillment == "delivery" { quoteID = nil; scheduleQuote() }
                }
                TextField("Custom tip $ (optional)", text: $customTip)
                    .keyboardType(.decimalPad)
            }
            if session.isSignedIn, let balance = session.pointsBalance, balance >= 50 {
                Section("Points") {
                    if session.pointsUnlocked {
                        Toggle("Use points (\(balance) pts, 50 = $2 off)", isOn: $usePoints)
                    } else {
                        Text("\(balance) points — spend $100 this month to unlock redemption.")
                            .foregroundStyle(.secondary)
                    }
                }
            } else if !session.isSignedIn {
                Section { Text("Sign in (Account tab) to earn points on this order.")
                    .foregroundStyle(.secondary) }
            }
            Section {
                Toggle(isOn: $smsConsent) {
                    Text("Optional: Text me updates about my order (confirmation, ready-for-pickup, and delivery updates).")
                        .font(.subheadline)
                }
                Text("Consent is not a condition of purchase — you can order without agreeing to texts. Message frequency varies; msg & data rates may apply. Reply STOP to opt out, HELP for help.")
                    .font(.caption).foregroundStyle(.secondary)
            }
            Section {
                row("Subtotal", cart.subtotalCents)
                if discountCents > 0 { row("Loyalty discount", -discountCents) }
                row("Sales tax (8%)", taxCents)
                if fulfillment == "delivery" { row("Delivery fee", deliveryCents ?? 0) }
                if tipCents > 0 { row("Tip", tipCents) }
                HStack { Text("Estimated total").bold(); Spacer()
                    Text(centsText(estimateCents)).bold() }
                if let message { Text(message).foregroundStyle(.red) }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .safeAreaInset(edge: .bottom) {
            Button {
                Task {
                    if paymentCompleted { await confirmPayment() }
                    else { await placeOrder() }
                }
            } label: {
                if busy || placing { ProgressView().tint(.white) }
                else if paymentCompleted {
                    Text("Finish confirming payment")
                        .font(.headline)
                } else {
                    Text("Pay \(centsText(estimateCents)) · Apple Pay / Card")
                        .font(.headline)
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 14)
            .background(Theme.terracotta)
            .foregroundStyle(.white)
            .clipShape(RoundedRectangle(cornerRadius: 16))
            .padding(.horizontal)
            .padding(.bottom, 8)
            .disabled(busy || placing)
        }
    }

    private func row(_ label: String, _ cents: Int) -> some View {
        HStack { Text(label); Spacer(); Text(centsText(cents)) }
    }

    // Auto-calculate the delivery fee shortly after typing stops.
    private func scheduleQuote() {
        quoteTask?.cancel()
        guard fulfillment == "delivery", address.count > 10 else { return }
        quoteTask = Task {
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            if Task.isCancelled { return }
            await fetchQuote()
        }
    }

    private func fetchQuote() async {
        busy = true; defer { busy = false }
        do {
            let data = try await session.request("/api/delivery-quote", method: "POST", body: [
                "address": address, "subtotal_cents": cart.subtotalCents,
                "tip_cents": tipCents, "name": name, "phone": phone,
            ])
            struct Quote: Decodable {
                let quoteID: String?; let deliveryChargeCents: Int?
                let expiresAt: String?
                let error: String?; let message: String?
                enum CodingKeys: String, CodingKey {
                    case quoteID = "quote_id"
                    case deliveryChargeCents = "delivery_charge_cents"
                    case expiresAt = "expires_at"
                    case error, message
                }
            }
            let quote = try JSONDecoder().decode(Quote.self, from: data)
            if let id = quote.quoteID {
                quoteID = id; deliveryCents = quote.deliveryChargeCents; message = nil
                let iso = ISO8601DateFormatter()
                iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
                quoteExpiresAt = quote.expiresAt.flatMap {
                    iso.date(from: $0) ?? ISO8601DateFormatter().date(from: $0)
                }
            } else {
                message = quote.message ?? "Delivery is not available for that address."
            }
        } catch { message = error.localizedDescription }
    }

    private func placeOrder() async {
        guard !placing, !paymentCompleted else { return }
        placing = true
        defer { placing = false }
        // Refresh the Supabase session first: an expired access
        // token would make the server treat this as a guest order
        // (no points earned/redeemed) while the app shows signed-in.
        await session.refreshSessionIfNeeded()
        if fulfillment == "delivery" {
            // An expired quote can never be spent; re-quote and let
            // the customer see the refreshed fee before paying.
            // (Previously the stale quoteID was retried forever.)
            if let quoteExpiresAt, quoteExpiresAt <= Date() {
                quoteID = nil; deliveryCents = nil; self.quoteExpiresAt = nil
            }
            if quoteID == nil {
                await fetchQuote()
                if quoteID == nil { return }
            }
        }
        busy = true; defer { busy = false }
        do {
            var body: [String: Any] = [
                "items": cart.apiItems, "customer_name": name, "customer_phone": phone,
                "fulfillment": fulfillment,
                "tip_percent": customTipCents == nil ? tipPercent : 0,
                "tip_custom_cents": customTipCents ?? 0,
                "sms_consent": smsConsent, "use_points": usePoints, "note": note,
            ]
            if fulfillment == "delivery" {
                body["delivery_address"] = address
                body["delivery_quote_id"] = quoteID ?? ""
            }
            if fulfillment == "pickup" && scheduleLater {
                body["scheduled_for"] = ISO8601DateFormatter().string(from: pickupDate)
            }
            let data = try await session.request("/api/app/checkout", method: "POST", body: body)
            struct Checkout: Decodable {
                let orderID: Int; let clientSecret: String?; let publishableKey: String?
                let pointsToEarn: Int?; let paid: Bool?
                enum CodingKeys: String, CodingKey {
                    case orderID = "order_id"
                    case clientSecret = "client_secret"
                    case publishableKey = "publishable_key"
                    case pointsToEarn = "points_to_earn"
                    case paid
                }
            }
            let checkout = try JSONDecoder().decode(Checkout.self, from: data)
            // $0 due (points and/or gift card covered the whole
            // order): the server already marked it paid and sends
            // no PaymentIntent — confirm here instead of reporting
            // card payment as unconfigured.
            if checkout.paid == true {
                pointsToEarn = checkout.pointsToEarn ?? 0
                confirmedOrderID = checkout.orderID
                cart.clear()
                await session.refreshAccount()
                return
            }
            guard let secret = checkout.clientSecret, let key = checkout.publishableKey, !key.isEmpty else {
                message = "Card payment is not configured yet. Please call us at 720-763-0786."
                return
            }
            pendingOrderID = checkout.orderID
            pointsToEarn = checkout.pointsToEarn ?? 0
            pendingIntentID = secret.components(separatedBy: "_secret_").first
            STPAPIClient.shared.publishableKey = key
            var config = PaymentSheet.Configuration()
            config.merchantDisplayName = "Madinah Market"
            config.applePay = .init(merchantId: session.config?.applePayMerchantID ?? "merchant.com.denverhalal.app",
                                    merchantCountryCode: "US")
            let sheet = PaymentSheet(paymentIntentClientSecret: secret, configuration: config)
            paymentSheet = sheet
            present(sheet)
        } catch {
            // A rejected quote (expired / already used / address
            // changed) must not be retried as-is: clear it so the
            // next Pay tap fetches a fresh fee to review.
            if error.localizedDescription.lowercased().contains("delivery quote") {
                quoteID = nil; deliveryCents = nil; quoteExpiresAt = nil
            }
            message = error.localizedDescription
        }
    }

    // Present via UIKit: the SwiftUI .paymentSheet modifier needs a
    // non-optional sheet, and swapping view identity to add it
    // prevented presentation.
    private func present(_ sheet: PaymentSheet) {
        DispatchQueue.main.async {
            guard let scene = UIApplication.shared.connectedScenes
                    .compactMap({ $0 as? UIWindowScene }).first,
                  var top = scene.windows.first(where: { $0.isKeyWindow })?.rootViewController
            else { message = "Could not open payment. Please try again."; return }
            while let presented = top.presentedViewController { top = presented }
            sheet.present(from: top) { result in
                switch result {
                case .completed:
                    paymentCompleted = true
                    Task { await confirmPayment() }
                case .canceled:
                    message = "Payment canceled — your bag is saved."
                case .failed(let error):
                    message = error.localizedDescription
                }
            }
        }
    }

    private func confirmPayment() async {
        guard let orderID = pendingOrderID, let intentID = pendingIntentID else { return }
        busy = true
        defer { busy = false }
        do {
            _ = try await session.request("/api/app/confirm", method: "POST",
                                          body: ["order_id": orderID, "payment_intent_id": intentID])
            paymentCompleted = false
            confirmedOrderID = orderID
            cart.clear()
            await session.refreshAccount()
        } catch {
            message = "Payment went through; confirmation is taking a moment. Order #\(orderID) — please call 720-763-0786 if you do not get a confirmation."
        }
    }
}
