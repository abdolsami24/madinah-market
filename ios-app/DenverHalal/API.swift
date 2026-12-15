import Foundation
import CryptoKit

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
        didSet { UserDefaults.standard.set(accessToken, forKey: "accessToken") }
    }
    @Published var email: String = ""
    @Published var pointsBalance: Int?
    @Published var pointsUnlocked = false
    @Published var config: AppConfig?

    init() { accessToken = UserDefaults.standard.string(forKey: "accessToken") }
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

    private func acceptSession(_ json: [String: Any]) {
        accessToken = json["access_token"] as? String
        if let user = json["user"] as? [String: Any] { email = user["email"] as? String ?? email }
        Task { await refreshAccount() }
    }

    func signIn(email: String, password: String) async throws {
        let json = try await supabaseAuth("/auth/v1/token?grant_type=password",
                                          body: ["email": email, "password": password])
        acceptSession(json)
    }

    func signUp(email: String, password: String) async throws {
        let json = try await supabaseAuth("/auth/v1/signup",
                                          body: ["email": email, "password": password])
        if json["access_token"] != nil { acceptSession(json) }
        else { throw NSError(domain: "auth", code: 0, userInfo: [NSLocalizedDescriptionKey: "Account created — check your email to confirm, then sign in."]) }
    }

    func signInWithApple(idToken: String, nonce: String) async throws {
        let json = try await supabaseAuth("/auth/v1/token?grant_type=id_token",
                                          body: ["provider": "apple", "id_token": idToken, "nonce": nonce])
        acceptSession(json)
    }

    func signOut() { accessToken = nil; email = ""; pointsBalance = nil; pointsUnlocked = false }

    func refreshAccount() async {
        guard isSignedIn else { return }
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
