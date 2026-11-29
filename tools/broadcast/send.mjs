#!/usr/bin/env node
// tools/broadcast/send.mjs — list emails through Resend Broadcasts.
//
// an email is a module in tools/broadcast/emails/ exporting
// { name, segment, subject, html, text } ({{{RESEND_UNSUBSCRIBE_URL}}} where the
// unsubscribe link goes — Resend fills it per contact).
//
//   export RESEND_API_KEY=$(netlify env:get RESEND_API_KEY)
//   node tools/broadcast/send.mjs <email> --test <address>   one copy via /emails (unsubscribe link → the site)
//   node tools/broadcast/send.mjs <email> --draft            create the broadcast in Resend, NOT sent (review it there)
//   node tools/broadcast/send.mjs --send <broadcast id>      send a draft to its segment — only on Chris's go
//
// <email> = a file name in emails/ (no .mjs) or a path.

import path from "node:path";
import { pathToFileURL } from "node:url";

const FROM = "NEWSPEECH <listen@newspeechsound.com>"; // the name inboxes show; replies go to REPLY_TO
const REPLY_TO = "newspeechsound@gmail.com";           // listen@ is send-only
const KEY = process.env.RESEND_API_KEY || "";
if (!KEY.startsWith("re_")) { console.error("RESEND_API_KEY missing (export it from netlify env:get)"); process.exit(1); }

async function api(method, p, body) {
  const r = await fetch("https://api.resend.com" + p, {
    method,
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${JSON.stringify(j)}`);
  return j;
}

async function load(arg) {
  const file = arg.includes("/") || arg.endsWith(".mjs") ? path.resolve(arg) : path.join(import.meta.dirname, "emails", arg + ".mjs");
  return import(pathToFileURL(file).href);
}

const [a, b, c] = process.argv.slice(2);

if (a === "--send") {
  if (!b) throw new Error("--send <broadcast id>");
  const r = await api("POST", `/broadcasts/${b}/send`, {});
  console.log("sent", r.id);
} else if (a && b === "--test") {
  if (!c) throw new Error("--test <address>");
  const m = await load(a);
  const fill = (s) => s.replaceAll("{{{RESEND_UNSUBSCRIBE_URL}}}", "https://www.newspeechsound.com/");
  const r = await api("POST", "/emails", { from: FROM, to: [c], reply_to: REPLY_TO, subject: "[test] " + m.subject, html: fill(m.html), text: fill(m.text) });
  console.log("test sent", r.id);
} else if (a && b === "--draft") {
  const m = await load(a);
  const segs = (await api("GET", "/segments")).data || [];
  const seg = segs.find((s) => s.name.toLowerCase() === String(m.segment).toLowerCase());
  if (!seg) throw new Error(`no segment "${m.segment}" (have: ${segs.map((s) => s.name).join(", ")})`);
  const r = await api("POST", "/broadcasts", { segment_id: seg.id, from: FROM, reply_to: REPLY_TO, subject: m.subject, html: m.html, text: m.text, name: m.name });
  console.log(`draft ${r.id} → segment ${seg.name} (not sent)`);
} else {
  console.error("usage: send.mjs <email> --test <address> | <email> --draft | --send <broadcast id>");
  process.exit(1);
}
