"use client";

// Shared header for the customer pages (Home, Menu, Deals, Rewards,
// Visit, Account): a thin info bar over a deep-green "stage" header with
// the brand, pill navigation and a saffron bag button — mirroring the
// reference site's WebHeader. Hidden on the staff screens (/kitchen,
// /display, /admin) which are full-screen apps of their own.

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { CART_EVENT, loadCart, cartItemCount } from "@/lib/cartClient";
import {
  DEFAULT_HOURS_CONFIG,
  denverParts,
  formatMinutes,
  pickupWindows,
  type HoursConfig,
} from "@/lib/hours";

const LINKS = [
  { href: "/", label: "Home" },
  { href: "/menu", label: "Menu" },
  { href: "/deals", label: "Deals" },
  { href: "/rewards", label: "Rewards" },
  { href: "/gift-card", label: "Gift Cards" },
  { href: "/visit", label: "Visit" },
  { href: "/account", label: "Account" },
  { href: "/track", label: "Track order" },
];


/** Compact top-bar time: 600 -> "10", 1185 -> "7:45" (no AM/PM, as before). */
function compactTime(mins: number, alwaysMinutes: boolean): string {
  const h24 = Math.floor(mins / 60);
  const m = mins % 60;
  const h = h24 % 12 === 0 ? 12 : h24 % 12;
  return alwaysMinutes || m !== 0
    ? `${h}:${String(m).padStart(2, "0")}`
    : `${h}`;
}


export default function TopNav() {
  const pathname = usePathname();
  const [count, setCount] = useState(0);
  const [subtotalCents, setSubtotalCents] = useState(0);
  const [open, setOpen] = useState(false);
  // Open-now status for the header (Lovable port round 2): computed
  // from the same pickup windows the info bar prints, in Denver
  // time, refreshed every minute. Null until the first client compute
  // so server and first client render agree.
  const [openStatus, setOpenStatus] = useState<{
    isOpen: boolean;
    text: string;
  } | null>(null);
  // Admin-editable pickup hours (public /api/admin state), with
  // the built-in defaults until the fetch lands / if it fails —
  // the bar must not keep printing the defaults after Sami edits
  // hours in Admin while checkout enforces the edited windows.
  const [hoursCfg, setHoursCfg] = useState<HoursConfig>(DEFAULT_HOURS_CONFIG);
  useEffect(() => {
    let alive = true;
    fetch("/api/admin")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const h = d?.hours as HoursConfig | undefined;
        const win = (w: unknown) =>
          !!w &&
          typeof (w as { open?: unknown }).open === "number" &&
          typeof (w as { close?: unknown }).close === "number";
        if (
          alive &&
          h &&
          win(h.pickup_mon_sat) &&
          win(h.pickup_sun) &&
          win(h.delivery_mon_sat) &&
          win(h.delivery_sun)
        ) {
          setHoursCfg(h);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  const pickupWins = pickupWindows(hoursCfg);
  const pickupBar = `Pickup: Mon\u2013Sat ${compactTime(pickupWins[1].open, false)}\u2013${compactTime(pickupWins[1].close, true)} \u00b7 Sun ${compactTime(pickupWins[0].open, false)}\u2013${compactTime(pickupWins[0].close, true)}`;

  useEffect(() => {
    const compute = () => {
      const parts = denverParts(new Date());
      const win = pickupWindows(hoursCfg)[parts.dayIndex];
      const isOpen = parts.minutes >= win.open && parts.minutes < win.close;
      setOpenStatus({
        isOpen,
        text: isOpen
          ? `Pickup open · until ${formatMinutes(win.close)}`
          : `Pickup closed · opens ${formatMinutes(win.open)}`,
      });
    };
    compute();
    const t = setInterval(compute, 60000);
    return () => clearInterval(t);
  }, [hoursCfg]);

  useEffect(() => {
    const update = () => {
      setCount(cartItemCount(loadCart()));
      try {
        setSubtotalCents(
          Number(localStorage.getItem("mm_cart_subtotal_cents") || 0)
        );
      } catch {
        setSubtotalCents(0);
      }
    };
    update();
    window.addEventListener(CART_EVENT, update);
    window.addEventListener("storage", update);
    return () => {
      window.removeEventListener(CART_EVENT, update);
      window.removeEventListener("storage", update);
    };
  }, [pathname]);

  // Close the mobile menu whenever the page changes.
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  if (
    pathname?.startsWith("/kitchen") ||
    pathname?.startsWith("/display") ||
    pathname?.startsWith("/admin")
  ) {
    return null;
  }

  return (
    <>
      <div className="topbar">
        <span>📍 3126 S Parker Rd, Aurora, CO 80014</span>
        <a href="tel:+17207630786">📞 720-763-0786</a>
        <span>🕙 {pickupBar}</span>
      </div>
      <header className="site-header">
        <div className="header-inner">
          <Link href="/" className="brand">
            <h1 className="brand-h1">
              <span className="brand-chip">
                <img
                  className="brand-logo"
                  src="/logo.png"
                  alt="Madinah Bakery & Kabob"
                />
              </span>
            </h1>
          </Link>
          <span className="halal-badge">100% Halal</span>
          <span className="header-spacer" />
          <div className="header-contact">
            <a className="header-phone" href="tel:+17207630786">
              720-763-0786
            </a>
            {openStatus && (
              <span
                className={openStatus.isOpen ? "open-status" : "open-status closed"}
              >
                <span className="dot" aria-hidden="true" />
                {openStatus.text}
              </span>
            )}
          </div>
          {pathname === "/menu" && count > 0 ? (
            <button
              type="button"
              className="bag-btn"
              onClick={() =>
                window.dispatchEvent(new CustomEvent("mm:open-checkout"))
              }
            >
              Order Now
            </button>
          ) : (
            <Link href="/menu" className="bag-btn">
              Order Now
            </Link>
          )}
          <button
            type="button"
            className="nav-toggle"
            aria-label={open ? "Close menu" : "Open menu"}
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? "✕" : "☰"}
          </button>
        </div>
        <div className="nav-row">
          <nav className={open ? "main-nav open" : "main-nav"} aria-label="Main">
            {LINKS.map((l) => (
              <Link
                key={l.href}
                href={l.href}
                className={pathname === l.href ? "active" : ""}
              >
                {l.label}
              </Link>
            ))}
          </nav>
        </div>
      </header>
    </>
  );
}
