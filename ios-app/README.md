# Madinah Market — Native iOS App

Spec: `~/workspace/goals/madinah-market-ios-and-android-apps/files/ios-native-app-spec-2026-12-09.md`
(Sami approved the spec and Stage 0 on 2026-12-09.)

## Stage 0 status
- [x] Backend menu door: `GET /api/app/menu` (live site, additive, read-only)
- [ ] Bundle ID + team confirmed from App Store Connect — waiting on Sami's screenshot of the "Denver Halal" app record (App Information page)
- [ ] Xcode project scaffold (needs the bundle ID first)
- [ ] GitHub Actions macOS build → TestFlight (needs Sami to add the App Store Connect API key secrets to GitHub himself)
- [ ] `POST /api/app/checkout` — built with Stage 1, reusing lib/checkout pricing + order creation, returning a Stripe PaymentIntent for PaymentSheet / Apple Pay

## Rules
- The app talks only to `/api/app/*` endpoints; all prices/fees are computed server-side by the same code as the website.
- Ships as an update to the existing "Denver Halal" app record (same bundle ID) so current users auto-update.
