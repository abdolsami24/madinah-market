// Stripe server client — created lazily so the app can run (and build)
// with no key configured. An empty STRIPE_SECRET_KEY means TEST MODE
// in development only: orders are marked "test_paid" by /api/test-pay
// with no real charge. In production a missing key is a
// misconfiguration and payment fails closed (503) — a production
// deploy must never silently give food away as test_paid.

import Stripe from "stripe";

export function stripeConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY);
}

export function stripeTestMode(): boolean {
  return !stripeConfigured() && process.env.NODE_ENV !== "production";
}

/**
 * A Stripe TEST key on the production deployment: checkout would
 * complete with test cards (4242…) and mark real orders paid with
 * no money taken. VERCEL_ENV distinguishes production from preview
 * deployments, where a test key is legitimate staging.
 */
export function stripeTestKeyInProduction(): boolean {
  const key = process.env.STRIPE_SECRET_KEY ?? "";
  return (
    process.env.VERCEL_ENV === "production" &&
    (key.startsWith("sk_test_") || key.startsWith("rk_test_"))
  );
}

/**
 * Production deploy with no usable Stripe key (missing, or a test
 * key on the production deployment): fail closed, never test-pay.
 */
export function stripeMissingInProduction(): boolean {
  return (
    (!stripeConfigured() && process.env.NODE_ENV === "production") ||
    stripeTestKeyInProduction()
  );
}

let stripeClient: Stripe | null = null;

export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("STRIPE_SECRET_KEY is not configured");
  if (!stripeClient) {
    stripeClient = new Stripe(key, { apiVersion: "2025-02-24.acacia" });
  }
  return stripeClient;
}

export function siteUrl(): string {
  // The fallback is the production domain, never localhost: if the
  // NEXT_PUBLIC_SITE_URL env var is missing in Vercel, customer and
  // driver links (SMS tracking, printed QR codes) must still point
  // at the real site. The env var wins whenever it is set.
  return (process.env.NEXT_PUBLIC_SITE_URL || "https://www.denverhalal.com").replace(/\/$/, "");
}
