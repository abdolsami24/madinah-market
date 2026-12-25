// Terms and conditions for Madinah Market online ordering,
// including the SMS (text message) order-update program terms
// required for A2P 10DLC registration. Linked from the site footer flow.

export const metadata = {
  title: "Terms & Conditions — Madinah Market",
  description:
    "Terms for ordering from Madinah Market in Aurora, CO: orders and payment, optional SMS order updates, loyalty points, gift cards and free delivery.",
  openGraph: {
    title: "Terms & Conditions — Madinah Market",
    description:
      "Ordering terms for Madinah Market, Aurora, CO — payment, optional text updates, rewards and gift cards.",
    url: "https://www.denverhalal.com/terms",
    images: ["/logo.png"],
  },
};

export default function TermsPage() {
  return (
    <main
      style={{
        maxWidth: 760,
        margin: "0 auto",
        padding: "2rem 1.25rem 4rem",
        lineHeight: 1.65,
      }}
    >
      <p>
        <a href="/menu">← Back to menu</a>
      </p>
      <h1>Terms &amp; Conditions — Madinah Market</h1>
      <p>
        <em>Last updated: December 24, 2026</em>
      </p>
      <p>
        Madinah Market ("we", "us") operates this website for online food
        ordering (pickup and delivery). By placing an order on this website,
        you agree to these terms.
      </p>

      <h2>Orders and payment</h2>
      <ul>
        <li>
          Prices are shown in US dollars and may change without notice. The
          total shown at checkout (including tax, any service fee, delivery
          fee, and tip) is the amount you pay.
        </li>
        <li>
          Card payments are processed by Stripe. An order is confirmed when
          payment succeeds and you receive an order confirmation.
        </li>
        <li>
          Pickup orders are held at the restaurant counter. Delivery orders
          are delivered to the address you provide at checkout by our
          delivery partner.
        </li>
        <li>
          If we cannot complete your order, we will contact you at the phone
          number you provided and arrange a refund or an alternative.
        </li>
      </ul>

      <h2>Text message (SMS) program — order updates</h2>
      <ul>
        <li>
          <strong>Program name:</strong> Madinah Market order updates.
        </li>
        <li>
          <strong>Optional checkbox:</strong> we send text messages only if
          you tick the <strong>optional</strong> SMS checkbox at checkout
          (&ldquo;Text me updates about my order&rdquo;). Providing your
          phone number by itself does not enroll you, and consent is not a
          condition of purchase — you can order without agreeing to texts.
        </li>
        <li>
          <strong>What we send:</strong> messages about your own order only
          — for example an order confirmation, a ready-for-pickup notice,
          and delivery status updates. We do not send marketing or
          promotional text messages under this program.
        </li>
        <li>
          <strong>Message frequency varies</strong> (normally 1–3 messages
          per order). <strong>Message and data rates may apply</strong>{" "}
          depending on your mobile carrier plan.
        </li>
        <li>
          <strong>Opt out:</strong> reply <strong>STOP</strong> to any
          message to stop receiving order-update texts. You will receive one
          final confirmation message.
        </li>
        <li>
          <strong>Help:</strong> reply <strong>HELP</strong> to any message,
          or call us at 720-763-0786.
        </li>
        <li>
          Mobile carriers are not liable for delayed or undelivered
          messages.
        </li>
      </ul>

      <h2>Loyalty points</h2>
      <p>
        If you order while signed in, you earn 1 point for every $2 paid on
        paid orders, from your very first order. 50 points can be redeemed
        for $2.00 off a future order, in whole 50-point blocks.
      </p>
      <ul>
        <li>
          <strong>$100 monthly unlock:</strong> points can be spent only in
          a calendar month (Denver time) in which your paid orders have
          already reached $100. Points collect before that, and each new
          month starts locked again until that month&apos;s paid orders
          reach $100.
        </li>
        <li>
          <strong>12-month expiry:</strong> points expire 12 months after
          the day they are earned.
        </li>
        <li>
          Points have no cash value, cannot be transferred, and may be
          adjusted if an order is cancelled or refunded.
        </li>
      </ul>

      <h2>Gift cards</h2>
      <ul>
        <li>
          eGift cards are delivered by email to the recipient you name and
          can be used at checkout on this website (www.denverhalal.com) and
          at our in-store kiosk. Gift-card code entry in our mobile app is
          coming soon; until it launches, please use the website or kiosk.
        </li>
        <li>
          Gift cards have no expiry date and no fees; any unused balance
          stays on the card until it is spent.
        </li>
        <li>
          Gift cards are for food and drink at Madinah Market and are not
          redeemable for cash — except that, as Colorado law provides, a
          remaining balance of $5.00 or less will be paid in cash on
          request.
        </li>
        <li>
          Treat your gift-card code like cash: anyone with the code can
          spend it. If you lose a code, contact us and we will help if we
          can identify the card.
        </li>
      </ul>

      <h2>Free delivery</h2>
      <p>
        When our free-delivery promotion is on, delivery orders whose food
        subtotal reaches $79.99 are delivered free. The threshold and
        whether the promotion applies to your order are shown at checkout
        before you pay.
      </p>

      <h2>Contact</h2>
      <p>
        Madinah Market
        <br />
        3126 S Parker Rd, Aurora, CO 80014
        <br />
        Phone: 720-763-0786
        <br />
        Email: Abdolsami@yahoo.com
      </p>
    </main>
  );
}
