// Customer SMS via Twilio — plain REST with fetch, no SDK dependency.
// If TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN + TWILIO_PHONE_NUMBER are
// not all set, every send is a no-op (mock mode) and the admin Security
// section reports Twilio as "not configured". SMS is ALWAYS
// best-effort: a failure is logged, never thrown — a text message must
// never break an order, a kitchen tap, or a webhook.

import { normalizePhone } from "./shipday";
import { siteUrl } from "./stripe";
import { formatMonthlyOrderNumber } from "./orderNumber";
import { getServiceClient, supabaseConfigured } from "./supabase/server";

export function twilioConfigured(): boolean {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
      process.env.TWILIO_AUTH_TOKEN &&
      process.env.TWILIO_PHONE_NUMBER
  );
}

// The approved A2P 10DLC campaign lives on the "madinah market"
// Messaging Service, so sends go out THROUGH the service
// (MessagingServiceSid) rather than from the raw number: carriers
// check the campaign association via the service, and direct
// From-number sends were still being filtered after campaign
// approval (retest 2026-11-30). The SID is an identifier, not a
// secret. TWILIO_MESSAGING_SERVICE_SID in Vercel overrides it; if
// neither is set we fall back to the plain From number.
const MESSAGING_SERVICE_SID =
  process.env.TWILIO_MESSAGING_SERVICE_SID ||
  "MGdd6a7a71aa7f0dc5d21d4872efb50a7b";

export async function sendSms(to: string, body: string): Promise<boolean> {
  if (!twilioConfigured()) return false;
  const phone = normalizePhone(to ?? "");
  if (phone.replace(/\D/g, "").length < 10) return false;
  try {
    const sid = process.env.TWILIO_ACCOUNT_SID!;
    const auth = Buffer.from(
      `${sid}:${process.env.TWILIO_AUTH_TOKEN!}`,
      "utf8"
    ).toString("base64");
    const params: Record<string, string> = {
      To: phone,
      Body: body.slice(0, 1500),
    };
    if (MESSAGING_SERVICE_SID) {
      params.MessagingServiceSid = MESSAGING_SERVICE_SID;
    } else {
      params.From = process.env.TWILIO_PHONE_NUMBER!;
    }
    const res = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`,
      {
        method: "POST",
        // A hung Twilio call must not hang its callers: the kitchen
        // feed and the printer bridge both await the auto-ready
        // sweep, which awaits this send.
        signal: AbortSignal.timeout(10000),
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(params).toString(),
      }
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.error(`[sms] Twilio HTTP ${res.status}: ${text.slice(0, 300)}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error("[sms] send failed:", err);
    return false;
  }
}

interface SmsOrder {
  id: number;
  /** Monthly display number — absent until the monthly schema runs
   *  or when the caller's select did not fetch it (resolved below). */
  monthly_key?: string | null;
  monthly_number?: number | null;
  customer_phone: string | null;
  fulfillment: string;
  // Twilio A2P consent: customer texts go ONLY to orders whose
  // customer ticked the optional SMS checkbox at checkout (the choice
  // is saved on the order as the consent record). Anything else —
  // false, null, or a row from before the column existed — means
  // NO texts. This is the rule that keeps the campaign compliant.
  sms_consent?: boolean | null;
}

/**
 * The order number as the customer sees it: the monthly number
 * (#01 restarting each Denver month), falling back to the internal
 * id. Callers that fetched the order with an explicit column list
 * may not carry monthly_number — resolve it with one fail-soft
 * lookup so every text shows the same number as the kitchen/ticket.
 * The track URL always keeps the internal id (unique forever).
 */
async function displayNumber(order: SmsOrder): Promise<string> {
  if (typeof order.monthly_number === "number" && order.monthly_number > 0) {
    return formatMonthlyOrderNumber(order);
  }
  try {
    if (supabaseConfigured()) {
      const { data } = await getServiceClient()
        .from("orders")
        .select("monthly_key, monthly_number")
        .eq("id", order.id)
        .maybeSingle();
      if (data?.monthly_number) {
        return formatMonthlyOrderNumber({
          id: order.id,
          monthly_key: data.monthly_key as string | null,
          monthly_number: data.monthly_number as number,
        });
      }
    }
  } catch {
    /* pre-migration or lookup hiccup — fall back to the internal id */
  }
  return formatMonthlyOrderNumber(order);
}

export function trackUrl(orderId: number): string {
  return `${siteUrl()}/track?order=${orderId}`;
}

/** (a) Order paid/confirmed — sent once from markOrderPaid. */
export async function smsOrderConfirmed(order: SmsOrder): Promise<void> {
  if (order.sms_consent !== true || !order.customer_phone) return;
  const kind =
    order.fulfillment === "delivery"
      ? "delivery"
      : order.fulfillment === "curbside"
        ? "curbside"
        : "pickup";
  await sendSms(
    order.customer_phone,
    `Madinah Market: Thank you! Your ${kind} order ${await displayNumber(order)} is confirmed. Track it here: ${trackUrl(order.id)}`
  );
}

/**
 * (b) Pickup / curbside order marked ready by the kitchen. The pickup
 * wording is unchanged; curbside tells the customer the food is being
 * brought out to their car.
 */
export async function smsPickupReady(order: SmsOrder): Promise<void> {
  if (order.sms_consent !== true || !order.customer_phone) return;
  if (order.fulfillment === "curbside") {
    await sendSms(
      order.customer_phone,
      `Madinah Market: Good news — your order ${await displayNumber(order)} is READY and we're bringing it out to your car now. 🚗`
    );
    return;
  }
  await sendSms(
    order.customer_phone,
    `Madinah Market: Good news — your order ${await displayNumber(order)} is READY for pickup at 3126 S Parker Rd, Aurora. See you soon!`
  );
}

/**
 * (d) Delivery is on its way — sent exactly once, on the heads-out
 * transition in applyDeliveryStatus. The link is the provider's live
 * map when we have one (DoorDash), otherwise our own track page
 * (House Delivery shows the driver's live position there).
 */
export async function smsDeliveryOnItsWay(
  order: SmsOrder,
  link: string | null
): Promise<void> {
  if (order.sms_consent !== true || !order.customer_phone) return;
  const url = link && link.startsWith("http") ? link : trackUrl(order.id);
  await sendSms(
    order.customer_phone,
    `Madinah Market: Good news — your order ${await displayNumber(order)} is on its way! Track it live here: ${url}`
  );
}

/** (c) Delivery order delivered (webhook / status refresh). */
export async function smsDeliveryDelivered(order: SmsOrder): Promise<void> {
  if (order.sms_consent !== true || !order.customer_phone) return;
  await sendSms(
    order.customer_phone,
    `Madinah Market: Your order ${await displayNumber(order)} has been delivered. Enjoy your meal! Questions? Call 720-763-0786.`
  );
}
