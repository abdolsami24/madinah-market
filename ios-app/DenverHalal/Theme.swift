import SwiftUI

// Website palette: cream #FBF7F0, terracotta #B85C38, deep green.
enum Theme {
    static let cream = Color(red: 0.984, green: 0.969, blue: 0.941)
    static let terracotta = Color(red: 0.722, green: 0.361, blue: 0.220)
    static let deepGreen = Color(red: 0.106, green: 0.278, blue: 0.208)
    static let ink = Color(red: 0.145, green: 0.110, blue: 0.086)

    static var background: Color {
        Color(UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0.09, green: 0.07, blue: 0.06, alpha: 1)
                : UIColor(red: 0.984, green: 0.969, blue: 0.941, alpha: 1)
        })
    }
    static var card: Color {
        Color(UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0.16, green: 0.13, blue: 0.11, alpha: 1)
                : UIColor.white
        })
    }
}

struct LogoHeader: View {
    var body: some View {
        HStack(spacing: 12) {
            AsyncImage(url: URL(string: "https://www.denverhalal.com/logo.png")) { phase in
                switch phase {
                case .success(let image):
                    image.resizable().scaledToFit()
                default:
                    Image(systemName: "fork.knife").foregroundStyle(.yellow)
                }
            }
            .frame(width: 52, height: 52)
            .background(Color.black.opacity(0.88))
            .clipShape(RoundedRectangle(cornerRadius: 12))

            VStack(alignment: .leading, spacing: 2) {
                Text("Madinah Bakery & Kabob")
                    .font(.headline)
                Text("100% Halal · 3126 S Parker Rd, Aurora")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
        }
    }
}
