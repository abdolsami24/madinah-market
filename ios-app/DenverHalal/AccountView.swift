import SwiftUI
import AuthenticationServices

struct AccountView: View {
    @EnvironmentObject var session: Session
    @State private var email = ""
    @State private var password = ""
    @State private var message: String?
    @State private var nonce = ""
    @State private var confirmDelete = false
    @State private var orders: [HistoryOrder] = []

    var body: some View {
        Form {
            Section { LogoHeader() }
            if session.isSignedIn {
                Section("Account") {
                    Text(session.email.isEmpty ? "Signed in" : session.email)
                    if let balance = session.pointsBalance {
                        Text(session.pointsUnlocked
                             ? "\(balance) points — unlocked, 50 pts = $2 off"
                             : "\(balance) points — spend $100 this month to unlock")
                    }
                    Button("Sign Out") { orders = []; session.signOut() }
                }
                if !orders.isEmpty {
                    Section("Your orders") {
                        ForEach(orders) { order in
                            HStack {
                                Text("Order #\(order.id)")
                                Spacer()
                                Text(order.statusText).foregroundStyle(.secondary)
                                if let total = order.totalCents {
                                    Text(String(format: "$%.2f", Double(total) / 100))
                                        .foregroundStyle(Theme.terracotta)
                                }
                            }
                        }
                    }
                }
                Section {
                    Button("Delete Account", role: .destructive) { confirmDelete = true }
                }
            } else {
                Section("Sign in for points") {
                    TextField("Email", text: $email)
                        .keyboardType(.emailAddress).textInputAutocapitalization(.never)
                    SecureField("Password", text: $password)
                    Button("Sign In") {
                        Task { await run { try await session.signIn(email: email, password: password) } }
                    }
                    Button("Forgot Password") {
                        Task { await run { try await session.resetPassword(email: email) } }
                    }
                    Button("Create Account") {
                        Task { await run { try await session.signUp(email: email, password: password) } }
                    }
                }
                Section {
                    SignInWithAppleButton(.signIn) { request in
                        nonce = randomNonce()
                        request.requestedScopes = [.fullName, .email]
                        request.nonce = sha256Hex(nonce)
                    } onCompletion: { result in
                        switch result {
                        case .success(let auth):
                            if let credential = auth.credential as? ASAuthorizationAppleIDCredential,
                               let tokenData = credential.identityToken,
                               let token = String(data: tokenData, encoding: .utf8) {
                                Task { await run { try await session.signInWithApple(idToken: token, nonce: nonce) } }
                            }
                        case .failure(let error):
                            let code = (error as NSError).code
                            if code == 1001 { message = nil }
                            else { message = "Apple sign-in isn't available — check you're signed into iCloud in Settings, or use Google/email." }
                        }
                    }
                    .frame(height: 44)
                    Button("Sign in with Google") {
                        Task { await run { try await session.signInWithGoogle() } }
                    }
                    .frame(height: 44)
                }
            }
            if let message { Section { Text(message).foregroundStyle(.secondary) } }
            Section("Legal") {
                Link("Privacy Policy", destination: URL(string: "https://www.denverhalal.com/privacy")!)
                Link("Terms of Service", destination: URL(string: "https://www.denverhalal.com/terms")!)
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .navigationTitle("Account")
        .task {
            await session.refreshAccount()
            if session.isSignedIn,
               let data = try? await session.request("/api/account/orders"),
               let decoded = try? JSONDecoder().decode(HistoryResponse.self, from: data) {
                orders = decoded.orders
            }
        }
        .confirmationDialog("Delete your account? This cannot be undone.",
                            isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete Account", role: .destructive) {
                Task { await run { try await session.deleteAccount() } }
            }
        }
    }

    private func run(_ action: () async throws -> Void) async {
        do { try await action(); message = nil }
        catch { message = error.localizedDescription }
    }
}


struct HistoryResponse: Decodable { let orders: [HistoryOrder] }

struct HistoryOrder: Decodable, Identifiable {
    let id: Int
    let totalCents: Int?
    let kitchenStatus: String?
    let paymentStatus: String?
    let createdAt: String?
    enum CodingKeys: String, CodingKey {
        case id
        case totalCents = "total_cents"
        case kitchenStatus = "kitchen_status"
        case paymentStatus = "payment_status"
        case createdAt = "created_at"
    }
    var statusText: String {
        let paid = (paymentStatus == "paid" || paymentStatus == "test_paid") ? "Paid" : "Unpaid"
        let base: String
        switch kitchenStatus {
        case "ready": base = "Ready"
        case "completed", "cleared": base = "Completed"
        case "cancelled": base = "Cancelled"
        case "accepted", "preparing": base = "Preparing"
        default: base = "Received"
        }
        return "\(base) · \(paid)"
    }
}
