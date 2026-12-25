// Privacy policy for Madinah Market. Required by Google
// for the "Sign in with Google" consent screen, and linked from the site.

export const metadata = {
  title: "Privacy Policy — Madinah Market",
  description:
    "How Madinah Market in Aurora, CO collects and uses order, account, gift-card and optional SMS information. We do not sell personal information.",
  openGraph: {
    title: "Privacy Policy — Madinah Market",
    description:
      "What information Madinah Market collects when you order, and how it is used.",
    url: "https://www.denverhalal.com/privacy",
    images: ["/logo.png"],
  },
};

export default function PrivacyPage() {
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
      <h1>Privacy Policy — Madinah Market</h1>
      <p>
        <em>Last updated: December 24, 2026</em>
      </p>
      <p>
        Madinah Market ("we", "us") operates this website for
        online food ordering (pickup and delivery). This page explains what
        information we collect and how we use it.
      </p>

      <h2>Information we collect</h2>
      <ul>
        <li>
          <strong>Order information:</strong> your name, phone number,
          delivery address (for delivery orders), and the items you order.
        </li>
        <li>
          <strong>Account information (optional):</strong> if you create an
          account or sign in with Google, we store your email address and,
          if you save them, your name, phone number, and default delivery
          address, plus your order history and loyalty points.
        </li>
        <li>
          <strong>Payment information:</strong> card payments are processed
          by Stripe. We do not see or store your full card number.
        </li>
        <li>
          <strong>Gift-card information:</strong> if you buy an eGift card,
          we store your name and email, the recipient&apos;s name and
          email, your optional message, the amount and balance, and the
          delivery date you choose.
        </li>
      </ul>

      <h2>How we use your information</h2>
      <ul>
        <li>To prepare and deliver your order.</li>
        <li>
          To contact you about your order (for example, if there is a
          question or a delay).
        </li>
        <li>
          To run your account, order history, and loyalty points if you
          sign in.
        </li>
        <li>
          For delivery orders, your address and phone number are shared
          with our delivery partner only so the driver can reach you.
        </li>
        <li>
          Gift-card recipient information (name, email and message) is
          used only to deliver the gift card by email and to send
          balance/used notices about that card — never for marketing.
        </li>
      </ul>

      <h2>Text messages (SMS)</h2>
      <p>
        At checkout you may tick the <strong>optional</strong> SMS
        checkbox (&ldquo;Text me updates about my order&rdquo;) to receive
        text messages about your order — for example an order
        confirmation, a ready-for-pickup notice, and delivery status
        updates. Providing your phone number by itself does not enroll
        you, and agreeing is never required:{" "}
        <strong>consent is not a condition of purchase</strong>, and you
        can place an order without agreeing to texts.
      </p>
      <ul>
        <li>
          Message frequency varies — typically a few messages per order.
        </li>
        <li>Message and data rates may apply.</li>
        <li>
          Reply <strong>STOP</strong> to opt out at any time, and{" "}
          <strong>HELP</strong> for help.
        </li>
        <li>
          We record your choice with your order. We do not share your
          phone number with third parties for their marketing.
        </li>
      </ul>

      <h2>What we do not do</h2>
      <ul>
        <li>We do not sell your personal information.</li>
        <li>We do not use your information for advertising by third parties.</li>
      </ul>

      <h2>Sign in with Google</h2>
      <p>
        If you choose "Sign in with Google", Google shares your name and
        email address with us so we can create and secure your account. We
        do not receive your Google password.
      </p>

      <h2>Your choices</h2>
      <p>
        You can order as a guest without an account. To see, correct, or
        delete the information we hold about you, contact us and we will
        help.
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
