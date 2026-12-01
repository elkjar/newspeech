// POST /api/stripe-webhook — Stripe calls this when a checkout completes.
// Point a webhook endpoint at it in the Stripe dashboard (event:
// checkout.session.completed) and put its signing secret in
// STRIPE_WEBHOOK_SECRET.
//
// Orders themselves live in Stripe (dashboard → payments, with the shipping
// address). This does two things: a paid live-mode order takes its items off
// the counted stock (netlify/lib/stock.mjs, once per session), then the buyer
// is filed into the mailing list — source "shop", property shop=<product id> —
// unless they opted out at checkout. A failed stock write or Resend call
// answers 500 so Stripe retries (the stock marker keeps a retry from counting
// twice).

import { findProduct, verifySignature } from "../lib/stripe.mjs";
import { takeOrder } from "../lib/stock.mjs";
import { client, normalizeEmail } from "../lib/resend.mjs";

export const config = { path: "/api/stripe-webhook" };

let resend = null;

export default async (req) => {
  if (req.method !== "POST") return new Response("post only", { status: 405 });

  // a misconfigured secret answers 500 (Stripe retries, and its delivery log
  // shows why) — only a real signature mismatch is the sender's fault
  const secret = (process.env.STRIPE_WEBHOOK_SECRET || "").trim();
  if (!secret.startsWith("whsec_")) {
    console.error("stripe-webhook: STRIPE_WEBHOOK_SECRET missing or not a whsec_ signing secret");
    return new Response("webhook secret misconfigured — expected the endpoint's whsec_ signing secret", { status: 500 });
  }

  const raw = await req.text();
  if (!verifySignature(raw, req.headers.get("stripe-signature"), secret)) {
    return new Response("bad signature", { status: 400 });
  }

  let event;
  try { event = JSON.parse(raw); } catch (_) { return new Response("bad body", { status: 400 }); }
  if (event.type !== "checkout.session.completed") return new Response(`ignored: ${event.type}`, { status: 200 });

  const s = event.data.object;
  const email = normalizeEmail(s.customer_details?.email);
  const product = s.metadata?.product || "";

  // stock: only real money counts (a sandbox order never eats a real copy)
  let stock = event.livemode ? "stock: not paid, not counted" : "stock: test mode, not counted";
  if (event.livemode && s.payment_status === "paid") {
    try {
      stock = "stock: " + await takeOrder(s.id, s.metadata?.items, findProduct);
      console.log(`stripe-webhook: ${stock}`);
    } catch (e) {
      console.error("stripe-webhook: stock:", e.message);
      return new Response(`stock failed: ${e.message.slice(0, 200)}`, { status: 500 });
    }
  }

  // null = Stripe didn't ask (locale doesn't require it) — a buyer, file them
  // the reply says what happened — it shows in Stripe's event-delivery log
  if (!email || s.consent?.promotions === "opt_out") {
    const why = email ? "buyer opted out" : "no email on the session";
    console.log(`stripe-webhook: ${product} — not filed (${why})`);
    return new Response(`${stock}; not filed: ${why}`, { status: 200 });
  }

  try {
    resend ||= client(process.env.RESEND_API_KEY);
    const r = await resend.subscribe({ email, source: "shop", shop: product });
    console.log(`stripe-webhook: ${r.created ? "new" : "known"} shop ${product}`);
    return new Response(`${stock}; filed: ${r.created ? "new" : "existing"} contact, segments ${r.segments.join("+") || "none"}, consent ${s.consent?.promotions ?? "not asked"}`, { status: 200 });
  } catch (e) {
    console.error("stripe-webhook:", e.message);
    return new Response(`${stock}; resend failed: ${e.message.slice(0, 200)}`, { status: 500 });
  }
};
