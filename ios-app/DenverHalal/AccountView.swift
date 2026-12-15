import SwiftUI
import AuthenticationServices

struct AccountView: View {
    @EnvironmentObject var session: Session
    @State private var email = ""
    @State private var password = ""
    @State private var message: String?
    @State private var nonce = ""
    @State private var confirmDelete = false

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
                    Button("Sign Out") { session.signOut() }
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
                            message = error.localizedDescription
                        }
                    }
                    .frame(height: 44)
                }
            }
            if let message { Section { Text(message).foregroundStyle(.secondary) } }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .navigationTitle("Account")
        .task { await session.refreshAccount() }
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
