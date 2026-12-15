// GET /api/app/config — PUBLIC keys only, so the native app never
// hardcodes them: Stripe publishable key + Supabase URL/anon key
// (all safe to expose; secrets stay server-side).
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({
    stripe_publishable_key:
      process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY || process.env.STRIPE_PUBLISHABLE_KEY || "",
    supabase_url: (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim(),
    supabase_anon_key: (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "").trim(),
    apple_pay_merchant_id: "merchant.com.denverhalal.app",
  });
}
