"use client";
import { useEffect, useState } from "react";
import { GIFT_DESIGNS } from "@/lib/giftCardDesigns";

const AMOUNTS = [1000, 2500, 5000, 10000];
export default function GiftCard() {
  const [ready, setReady] = useState<boolean | null>(null);
  const [design, setDesign] = useState<string>("madinah-food");
  const [amount, setAmount] = useState(2500);
  const [custom, setCustom] = useState("");
  const [form, setForm] = useState({ from_name: "", from_email: "", to_name: "", to_email: "", message: "", delivery_date: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [checkCode, setCheckCode] = useState("");
  const [balance, setBalance] = useState("");
  const d = GIFT_DESIGNS.find((x) => x.id === design) ?? GIFT_DESIGNS[0];
  const cents = custom ? Math.round(Number(custom) * 100) : amount;

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    fetch("/api/gift-card").then((r) => r.json()).then((x) => setReady(!!x.ready)).catch(() => setReady(false));
    if (q.get("paid") && q.get("session_id")) {
      fetch("/api/gift-card/verify", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: q.get("session_id") }) })
        .then((r) => r.json()).then((x) => setDone(x.paid
          ? `✅ Paid! Gift card for ${x.to_name ?? "your friend"} will be emailed${x.delivery_date ? ` on ${x.delivery_date}` : ""}. Receipt sent to your email.`
          : "Payment not confirmed yet — please check your email, or call us at 720-763-0786."))
        .catch(() => setDone("Payment not confirmed yet — please check your email, or call us at 720-763-0786."));
    }
    if (q.get("cancelled")) setError("Payment cancelled — no charge, no gift card sent.");
  }, []);

  async function buy() {
    setError("");
    if (!Number.isFinite(cents) || cents < 500 || cents > 50000) {
      setError("Enter a gift card amount between $5 and $500."); return;
    }
    if (!form.from_name.trim() || !form.from_email.trim() || !form.to_name.trim() || !form.to_email.trim()) {
      setError("Please fill in your name and email, and your friend's name and email."); return;
    }
    if (form.delivery_date && form.delivery_date < new Date().toLocaleDateString("en-CA")) {
      setError("Delivery date cannot be in the past."); return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/gift-card", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ design, amount_cents: cents, ...form, delivery_date: form.delivery_date || undefined }) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not start payment");
      window.location.href = data.url;
    } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); setBusy(false); }
  }
  async function check() {
    setBalance("Checking…");
    try {
      const res = await fetch(`/api/gift-card?code=${encodeURIComponent(checkCode.trim())}`);
      const data = await res.json().catch(() => ({}));
      setBalance(res.ok ? `Balance: $${(data.balance_cents / 100).toFixed(2)}` : data.error || "Not found");
    } catch {
      setBalance("Could not check the balance — please try again.");
    }
  }
  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));
  const field = (label: string, k: keyof typeof form, type = "text") => (
    <div className="field"><label htmlFor={`gift-${k}`}>{label}</label>
      <input id={`gift-${k}`} type={type} value={form[k]} onChange={(e) => set(k, e.target.value)} /></div>
  );

  if (ready === false) return <div className="panel"><h3>🎁 Gift cards coming soon</h3>
    <p>Please call us at 720-763-0786.</p></div>;
  return (
    <div style={{ maxWidth: 640, margin: "0 auto" }}>
      {done && <div className="fee-msg ok">{done}</div>}
      <div style={{ background: d.bg, color: d.fg, borderRadius: 16, padding: 24, textAlign: "center", marginBottom: 16 }}>
        <div style={{ fontSize: 40 }}>{d.emoji}</div>
        <h2 style={{ margin: "6px 0" }}>{d.label}</h2>
        <div style={{ fontSize: 34, fontWeight: 800 }}>{Number.isFinite(cents) ? `$${(cents / 100).toFixed(2)}` : "$—"}</div>
        <div>Madinah Market · 100% Halal</div>
      </div>
      <div className="panel">
        <h3>1. Pick design</h3>
        <div className="toggle-row" style={{ flexWrap: "wrap" }}>
          {GIFT_DESIGNS.map((x) => (
            <button type="button" key={x.id} className={design === x.id ? "active" : ""} onClick={() => setDesign(x.id)}>
              {x.emoji} {x.label}</button>))}
        </div>
        <h3>2. Amount</h3>
        <div className="toggle-row">
          {AMOUNTS.map((a) => (
            <button type="button" key={a} className={!custom && amount === a ? "active" : ""}
              onClick={() => { setAmount(a); setCustom(""); }}>${a / 100}</button>))}
        </div>
        <div className="field"><label htmlFor="gift-custom-amount">Custom amount $ ($5–$500)</label>
          <input id="gift-custom-amount" type="number" min="5" max="500" step="1" value={custom} onChange={(e) => setCustom(e.target.value)} /></div>
        <h3>3. From / To</h3>
        {field("From (your name) *", "from_name")}{field("Your email *", "from_email", "email")}
        {field("To (friend name) *", "to_name")}{field("Friend email *", "to_email", "email")}
        {field("Message (optional)", "message")}
        {field("Delivery date (blank = today)", "delivery_date", "date")}
        {error && <div className="form-error" role="alert">{error}</div>}
        <button type="button" className="checkout-btn" disabled={busy || ready === null} onClick={buy}>
          {busy ? "Opening secure payment…" : `Buy gift card ${Number.isFinite(cents) ? `$${(cents / 100).toFixed(2)}` : ""}`}
        </button>
        <p className="fee-msg">Emailed to your friend after payment, or on the delivery date you choose. Use it at checkout
          on this website or at the in-store kiosk (gift-card code entry in the app is
          coming soon). Balance stays until used. No expiry. Food only — except that,
          as Colorado law provides, a remaining balance of $5.00 or less will be paid
          in cash on request.</p>
      </div>
      <div className="panel" style={{ marginTop: 16 }}>
        <h3>Check balance</h3>
        <div className="field"><label htmlFor="gift-check-code">Gift card code</label>
          <input id="gift-check-code" value={checkCode} onChange={(e) => setCheckCode(e.target.value)} placeholder="MADINAH-XXXX-XXXX-XXXX-XXXX" autoComplete="off" /></div>
        <button type="button" className="checkout-btn" onClick={check}>Check balance</button>
        {balance && <p className="fee-msg" role="status">{balance}</p>}
      </div>
    </div>
  );
}
