// GET /api/stock — { id: left } for every product shop.json counts (`stock`).
// the shelf, the product pages and the cart read it (netlify/lib/stock.mjs).

import { catalog } from "../lib/stripe.mjs";
import { stockList } from "../lib/stock.mjs";

export const config = { path: "/api/stock" };

export default async () => {
  try {
    const left = await stockList(catalog.products);
    return new Response(JSON.stringify(left), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch (e) {
    console.error("stock:", e.message);
    return new Response(JSON.stringify({ error: "unavailable" }), { status: 503, headers: { "Content-Type": "application/json" } });
  }
};
