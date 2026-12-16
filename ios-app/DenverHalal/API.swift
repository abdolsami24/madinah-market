import Foundation
import CryptoKit
import AuthenticationServices
import UIKit

// Talks to denverhalal.com app APIs + Supabase Auth REST.
// Public keys come from GET /api/app/config (never hardcoded secrets).

struct AppConfig: Decodable {
    let stripePublishableKey: String
    let supabaseURL: String
    let supabaseAnonKey: String
    let applePayMerchantID: String
    enum CodingKeys: String, CodingKey {
        case stripePublishableKey = "stripe_publishable_key"
        case supabaseURL = "supabase_url"
        case supabaseAnonKey = "supabase_anon_key"
        case applePayMerchantID = "apple_pay_merchant_id"
    }
}

struct APIError: Decodable { let error: String?; let code: String? }

@MainActor
final class Session: ObservableObject {
    @Published var accessToken: String? {
        didSet {
            if let accessToken { UserDefaults.standard.set(accessToken, forKey: "accessToken") }
            else { UserDefaults.standard.removeObject(forKey: "accessToken") }
        }
    }
    var refreshToken: String? {
        didSet {
            if let refreshToken { UserDefaults.standard.set(refreshToken, forKey: "refreshToken") }
            else { UserDefaults.standard.removeObject(forKey: "refreshToken") }
        }
    }
    @Published var email: String = ""
    @Published var pointsBalance: Int?
    @Published var pointsUnlocked = false
    @Published var config: AppConfig?

    init() {
        accessToken = UserDefaults.standard.string(forKey: "accessToken")
        refreshToken = UserDefaults.standard.string(forKey: "refreshToken")
    }
    var isSignedIn: Bool { accessToken != nil }

    func loadConfig() async {
        guard config == nil,
              let url = URL(string: "https://www.denverhalal.com/api/app/config"),
              let (data, _) = try? await URLSession.shared.data(from: url)
        else { return }
        config = try? JSONDecoder().decode(AppConfig.self, from: data)
    }

    func request(_ path: String, method: String = "GET", body: [String: Any]? = nil) async throws -> Data {
        var req = URLRequest(url: URL(string: "https://www.denverhalal.com" + path)!)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let accessToken { req.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization") }
        if let body { req.httpBody = try JSONSerialization.data(withJSONObject: body) }
        let (data, response) = try await URLSession.shared.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status >= 400 {
            let msg = (try? JSONDecoder().decode(APIError.self, from: data))?.error
            throw NSError(domain: "api", code: status,
                          userInfo: [NSLocalizedDescriptionKey: msg ?? "Request failed (\(status))"])
        }
        return data
    }

    // MARK: Supabase Auth REST

    private func supabaseAuth(_ path: String, body: [String: Any]) async throws -> [String: Any] {
        await loadConfig()
        guard let config, !config.supabaseURL.isEmpty else {
            throw NSError(domain: "auth", code: 0, userInfo: [NSLocalizedDescriptionKey: "Sign-in is not configured yet."])
        }
        var req = URLRequest(url: URL(string: config.supabaseURL + path)!)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(config.supabaseAnonKey, forHTTPHeaderField: "apikey")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await URLSession.shared.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        if status >= 400 {
            let msg = (json["error_description"] as? String) ?? (json["msg"] as? String) ?? "Sign-in failed."
            throw NSError(domain: "auth", code: status, userInfo: [NSLocalizedDescriptionKey: msg])
        }
        return json
    }

    private func acceptSession(_ json: [String: Any], refreshAccountAfter: Bool = true) {
        accessToken = json["access_token"] as? String
        if let rt = json["refresh_token"] as? String { refreshToken = rt }
        if let user = json["user"] as? [String: Any] { email = user["email"] as? String ?? email }
        if refreshAccountAfter { Task { await refreshAccount() } }
    }

    func signIn(email: String, password: String) async throws {
        let clean = email.trimmingCharacters(in: .whitespaces).lowercased()
        guard clean.contains("@"), !password.isEmpty else {
            throw NSError(domain: "auth", code: 0, userInfo: [NSLocalizedDescriptionKey: "Enter your email and password."])
        }
        do {
            let json = try await supabaseAuth("/auth/v1/token?grant_type=password",
                                              body: ["email": clean, "password": password])
            acceptSession(json)
        } catch {
            throw NSError(domain: "auth", code: 0, userInfo: [NSLocalizedDescriptionKey: "Sign-in failed. Check email/password — if you joined with Google, use Sign in with Google."])
        }
    }

    func resetPassword(email: String) async throws {
        let clean = email.trimmingCharacters(in: .whitespaces).lowercased()
        guard clean.contains("@") else {
            throw NSError(domain: "auth", code: 0, userInfo: [NSLocalizedDescriptionKey: "Enter your email first."])
        }
        _ = try await supabaseAuth("/auth/v1/recover", body: ["email": clean])
        throw NSError(domain: "auth", code: 0, userInfo: [NSLocalizedDescriptionKey: "Password reset email sent — check your inbox."])
    }

    func signUp(email: String, password: String) async throws {
        let clean = email.trimmingCharacters(in: .whitespaces).lowercased()
        guard clean.contains("@"), password.count >= 6 else {
            throw NSError(domain: "auth", code: 0, userInfo: [NSLocalizedDescriptionKey: "Enter a valid email and a password of 6+ characters."])
        }
        let json = try await supabaseAuth("/auth/v1/signup",
                                          body: ["email": clean, "password": password])
        if json["access_token"] != nil { acceptSession(json) }
        else { throw NSError(domain: "auth", code: 0, userInfo: [NSLocalizedDescriptionKey: "Check your email to confirm — or that email may already have an account: try Sign In or Google."]) }
    }

    func signInWithApple(idToken: String, nonce: String) async throws {
        let json = try await supabaseAuth("/auth/v1/token?grant_type=id_token",
                                          body: ["provider": "apple", "id_token": idToken, "nonce": nonce])
        acceptSession(json)
    }


    // Google sign-in via Supabase OAuth in a secure web sheet.
    // Redirect: denverhalal://auth-callback (must be added to Supabase
    // Auth -> URL Configuration -> Redirect URLs). Tokens return in
    // the URL fragment.
    func signInWithGoogle() async throws {
        await loadConfig()
        guard let config, !config.supabaseURL.isEmpty else {
            throw NSError(domain: "auth", code: 0, userInfo: [NSLocalizedDescriptionKey: "Sign-in is not configured yet."])
        }
        let redirect = "denverhalal://auth-callback"
        var comps = URLComponents(string: config.supabaseURL + "/auth/v1/authorize")!
        comps.queryItems = [
            URLQueryItem(name: "provider", value: "google"),
            URLQueryItem(name: "redirect_to", value: redirect),
        ]
        let callback: URL = try await withCheckedThrowingContinuation { cont in
            let session = ASWebAuthenticationSession(url: comps.url!, callbackURLScheme: "denverhalal") { url, error in
                if let url { cont.resume(returning: url) }
                else { cont.resume(throwing: error ?? NSError(domain: "auth", code: 0, userInfo: [NSLocalizedDescriptionKey: "Google sign-in was cancelled."])) }
            }
            session.presentationContextProvider = GoogleAuthAnchor.shared
            session.prefersEphemeralWebBrowserSession = false
            GoogleAuthAnchor.shared.session = session
            session.start()
        }
        let fragment = callback.fragment ?? ""
        var params: [String: String] = [:]
        for pair in fragment.split(separator: "&") {
            let kv = pair.split(separator: "=", maxSplits: 1)
            if kv.count == 2 { params[String(kv[0])] = String(kv[1]).removingPercentEncoding }
        }
        guard let token = params["access_token"] else {
            throw NSError(domain: "auth", code: 0, userInfo: [NSLocalizedDescriptionKey: params["error_description"] ?? "Google sign-in failed."])
        }
        accessToken = token
        if let rt = params["refresh_token"] { refreshToken = rt }
        await refreshAccount()
    }

    func signOut() {
        objectWillChange.send()
        accessToken = nil; refreshToken = nil; email = ""; pointsBalance = nil; pointsUnlocked = false
    }

    func refreshSessionIfNeeded() async {
        guard let current = refreshToken else { return }
        if let json = try? await supabaseAuth("/auth/v1/token?grant_type=refresh_token",
                                              body: ["refresh_token": current]) {
            guard refreshToken == current else { return }
            acceptSession(json, refreshAccountAfter: false)
        }
    }

    func refreshAccount() async {
        guard isSignedIn else { return }
        await refreshSessionIfNeeded()
        struct Account: Decodable {
            let email: String
            let points: Points?
            struct Points: Decodable { let balance: Int; let unlocked: Bool }
        }
        if let data = try? await request("/api/app/account"),
           let account = try? JSONDecoder().decode(Account.self, from: data) {
            email = account.email
            pointsBalance = account.points?.balance
            pointsUnlocked = account.points?.unlocked ?? false
        }
    }

    func deleteAccount() async throws {
        _ = try await request("/api/app/account", method: "DELETE")
        signOut()
    }
}

func randomNonce() -> String {
    var bytes = [UInt8](repeating: 0, count: 32)
    _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    return bytes.map { String(format: "%02x", $0) }.joined()
}

func sha256Hex(_ input: String) -> String {
    SHA256.hash(data: Data(input.utf8)).map { String(format: "%02x", $0) }.joined()
}

func centsText(_ cents: Int) -> String { String(format: "$%.2f", Double(cents) / 100.0) }


final class GoogleAuthAnchor: NSObject, ASWebAuthenticationPresentationContextProviding {
    static let shared = GoogleAuthAnchor()
    var session: ASWebAuthenticationSession?
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap { $0.windows }
            .first { $0.isKeyWindow } ?? ASPresentationAnchor()
    }
}
