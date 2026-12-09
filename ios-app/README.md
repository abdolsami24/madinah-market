# Madinah Market — Native iOS App

Spec: `~/workspace/goals/madinah-market-ios-and-android-apps/files/ios-native-app-spec-2026-12-09.md`
(Sami approved the spec and Stage 0 on 2026-12-09.)

## App record (confirmed from App Store Connect, 2026-12-09)
- App name: **Denver Halal** — ships as an update so current users auto-update
- **Bundle ID: `com.denverhalal.app`** (SKU is the same)
- Apple ID (app id): 6478000185
- Category: Food & Drink (primary), Lifestyle (secondary)
- Live version before this rewrite: 3.6.26 → native app starts at **4.0.0**

## Stage 0 status
- [x] Backend menu door: `GET /api/app/menu` (live site, additive, read-only)
- [x] Bundle ID + app record confirmed from App Store Connect (2026-12-09)
- [x] Xcode project scaffold — XcodeGen (`project.yml`) + SwiftUI menu app that
      loads the live menu (categories, items, prices, photos, option groups)
- [x] GitHub Actions macOS build → TestFlight workflow
      (`.github/workflows/ios-testflight.yml`, manual run)
- [ ] **Sami's homework:** add 4 secrets in GitHub → repo Settings → Secrets
      and variables → Actions: `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_PRIVATE_KEY`
      (contents of the App Store Connect API key .p8 file), `APPLE_TEAM_ID`.
      He creates the API key himself in App Store Connect → Users and Access →
      Integrations → App Store Connect API. Never paste secrets in chat.
- [ ] First TestFlight build (after the secrets exist)
- [ ] `POST /api/app/checkout` — built with Stage 1, reusing lib/checkout
      pricing + order creation, returning a Stripe PaymentIntent for
      PaymentSheet / Apple Pay

## Build notes
- The AppIcon 1024 PNG is generated in CI from the website's
  `public/icons/icon-512.png` (upscaled with `sips`), because the GitHub
  connector push is text-only. Replace with final 1024 art before the
  App Store release if a sharper original is available.
- Build number = GitHub run number, so every upload is unique.

## Rules
- The app talks only to `/api/app/*` endpoints; all prices/fees are computed
  server-side by the same code as the website.
- Ships as an update to the existing "Denver Halal" app record (same bundle
  ID) so current users auto-update.
