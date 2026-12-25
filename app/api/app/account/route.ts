// GET /api/app/account (Bearer Supabase token) -> email + points status.
// DELETE /api/app/account -> deletes the signed-in account (Apple
// requires in-app account deletion when sign-in is offered). Orders
// stay for restaurant records with user_id cleared by FK behavior;
// profile + auth user are removed.
import { NextResponse } from "next/server";
import { getServiceClient, verifyCustomerUser } from "@/lib/supabase/server";
import { getPointsStatus } from "@/lib/points";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const user = await verifyCustomerUser(req).catch(() => null);
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  let points = null;
  try {
    const s = await getPointsStatus(user.id);
    points = {
      balance: s.balance, unlocked: s.unlocked,
      month_spent_cents: s.monthSpentCents,
      unlock_target_cents: s.unlockTargetCents,
      remaining_to_unlock_cents: s.remainingToUnlockCents,
    };
  } catch (err) { console.error("[app/account] points failed:", err); }
  return NextResponse.json({ email: user.email ?? "", points });
}

export async function DELETE(req: Request) {
  const user = await verifyCustomerUser(req).catch(() => null);
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  try {
    const supabase = getServiceClient();
    // Delete the AUTH user first (re-audit 2026-12-24): profiles.id
    // cascades from auth.users, so this removes both. The old order
    // deleted the profile first — if deleteUser then failed (the
    // orders.user_id FK had no ON DELETE action), the account was
    // half-deleted: login alive, profile/role gone, retry impossible.
    // supabase/security-fix-2026-12-24.sql also makes orders.user_id
    // ON DELETE SET NULL so order history survives account deletion.
    const { error } = await supabase.auth.admin.deleteUser(user.id);
    if (error) throw error;
    await supabase.from("profiles").delete().eq("id", user.id);
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[app/account] delete failed:", err);
    return NextResponse.json({ error: "Could not delete account. Please call us at 720-763-0786." }, { status: 502 });
  }
}
