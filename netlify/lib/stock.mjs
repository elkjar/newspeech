// stock — how many of a counted product are left.
//
// a product counts its stock when shop.json gives it `stock` (a number). that
// number is only the starting count: the live one lives in Netlify Blobs
// (store "shop", key stock/<id>), written the first time an order takes from
// it. so after the first sale, editing shop.json changes nothing — set the
// live count by hand with
//   netlify blobs:set shop stock/<id> <n>
// (a refund, a copy sold at a show). products without `stock` aren't counted.
//
// the webhook takes stock once per paid live-mode checkout session (marker
// orders/<session id>), so a redelivered event doesn't count twice.

import { getStore } from "@netlify/blobs";

const STORE = "shop";
let store = null;
const shop = () => (store ||= getStore({ name: STORE, consistency: "strong" }));

// tests swap in an in-memory store
export function useStore(s) { store = s; }

export const counted = (product) => Number.isInteger(product?.stock);

// the live count, or null when the product isn't counted
export async function stockOf(product) {
  if (!counted(product)) return null;
  const v = await shop().get(`stock/${product.id}`, { type: "json" });
  return Number.isInteger(v) ? v : product.stock;
}

// { id: left } for every counted product in the list
export async function stockList(products) {
  const out = {};
  for (const p of products) if (counted(p)) out[p.id] = await stockOf(p);
  return out;
}

// lower one product's count by qty (not below 0). compare-and-set on the
// blob's etag so two orders landing together both count.
async function take(product, qty) {
  const key = `stock/${product.id}`;
  for (let i = 0; i < 8; i++) {
    const cur = await shop().getWithMetadata(key, { type: "json" });
    const have = cur && Number.isInteger(cur.data) ? cur.data : product.stock;
    const next = Math.max(0, have - qty);
    const r = cur && cur.etag
      ? await shop().setJSON(key, next, { onlyIfMatch: cur.etag })
      : await shop().setJSON(key, next, { onlyIfNew: true });
    if (r.modified) return next;
  }
  throw new Error(`stock: ${product.id} kept changing underfoot`);
}

// "dead-ocean-tape×2,tee-wordmark:M×1" (checkout's metadata.items) → [{ id, qty }]
export function parseItems(items) {
  return String(items || "").split(",").map((s) => {
    const m = /^([^:×]+)(?::[^×]*)?×(\d+)$/.exec(s.trim());
    return m ? { id: m[1], qty: Number(m[2]) } : null;
  }).filter(Boolean);
}

// take a paid session's items off the shelf, once. answers what it did.
export async function takeOrder(sessionId, items, findProduct) {
  const mark = `orders/${sessionId}`;
  if (await shop().get(mark)) return "already counted";
  const done = [];
  for (const { id, qty } of parseItems(items)) {
    const p = findProduct(id);
    if (!counted(p)) continue;
    done.push(`${id} ${await take(p, qty)} left`);
  }
  await shop().set(mark, String(Date.now()));
  return done.join(", ") || "nothing counted";
}
