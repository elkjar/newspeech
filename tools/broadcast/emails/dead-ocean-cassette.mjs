// the DEAD OCEAN cassette / release email — to the whole list (General).
// the letter is Chris's; the link rows under it are Claude's. same look as the download email
// (netlify/functions/listen.mjs): white, monospace, black wordmark.

const SITE = "https://www.newspeechsound.com";
const TAPE = `${SITE}/shop/dead-ocean-tape.html`;
const EP = `${SITE}/dead-ocean.html`;
const BANDCAMP = "https://newspeech.bandcamp.com/album/dead-ocean-ep";
const STREAMING = [
  ["apple music", "https://music.apple.com/us/album/dead-ocean-single/6828312483"],
  ["youtube music", "https://music.youtube.com/playlist?list=OLAK5uy_k2XRVAPRcjh8f4CklB8UAihTla9ZvhhmA"],
  ["tidal", "https://tidal.com/album/574169173"],
  ["amazon music", "https://music.amazon.com/albums/B0HPNP4972"],
  ["deezer", "https://www.deezer.com/album/1133562081"],
];

export const name = "dead ocean — cassette edition";
export const segment = "General";
export const subject = "DEAD OCEAN on cassette";

// Chris's copy (2026-11-28)
const hello = "Hey all!";
const intro = "Thanks for getting into this stuff so early and directly and enthusiastically. It's seriously very inspiring and I'm very grateful. Since you most likely got onto this mailing list from the website you might not know that the EP is out on streaming now (also bandcamp and subvert) but the way more interesting thing is that I've also created an upcycled cassette edition.";
const tape = "This is an upcycled real-time dubbed edition of 20 (for now?) cassettes with the EP on the A side and the RUINED edition on the B side. Whatever space is left after that is the music I've recorded over. All of these cassettes were sourced from thrift and music shops in order to reduce our environmental impact. Plus it's fun.";
const SUBVERT = "https://www.subvert.fm/newspeech";
const bc = "bandcamp + subvert:";
const st = "streaming:";
const free = "or on the site: listen, download it full res, or ruin it yourself.";

const btn = (href, label) => `<a href="${href}" style="display:inline-block;padding:8px 18px;border:1px solid #111111;color:#111111;text-decoration:none">${label}</a>`;
const a = (href, label) => `<a href="${href}" style="color:#111111">${label}</a>`;

export const html = `<!doctype html><html><body style="margin:0;padding:32px 24px;background:#ffffff;color:#111111;font:14px/1.6 Menlo,Consolas,monospace">
<div style="max-width:560px">
<img src="${SITE}/assets/email/ns-wordmark-black.png" width="240" height="19" alt="NEWSPEECH" style="display:block;border:0;outline:none;margin:0 0 32px">
<p style="margin:0 0 20px">${hello}</p>
<p style="margin:0 0 20px">${intro}</p>
<a href="${TAPE}"><img src="${SITE}/assets/shop/dead-ocean-tape/1.jpg" width="560" alt="DEAD OCEAN cassettes, NS:001" style="display:block;width:100%;max-width:560px;height:auto;border:0;margin:0 0 20px"></a>
<p style="margin:0 0 20px">${tape}</p>
<p style="margin:0 0 32px">${btn(TAPE, "get a tape — $5 →")}</p>
<p style="margin:0 0 10px">${bc}</p>
<p style="margin:0 0 24px">${a(BANDCAMP, "newspeech.bandcamp.com")} · ${a(SUBVERT, "subvert.fm/newspeech")}</p>
<p style="margin:0 0 10px">${st}</p>
<p style="margin:0 0 24px">${STREAMING.map(([l, h]) => a(h, l)).join(" · ")}</p>
<p style="margin:0 0 24px">${free} ${a(EP, "newspeechsound.com/dead-ocean")}</p>
<p style="margin:0 0 40px;color:#555555">— chris</p>
<p style="margin:0;color:#999999;font-size:11px">you're getting this because you signed up at newspeechsound.com. ${a("{{{RESEND_UNSUBSCRIBE_URL}}}", "unsubscribe")}</p>
</div>
</body></html>`;

export const text = [
  hello, "",
  intro, "",
  tape, "",
  `get a tape — $5: ${TAPE}`, "",
  bc, BANDCAMP, SUBVERT, "",
  st, ...STREAMING.map(([l, h]) => `${l}: ${h}`), "",
  free, EP, "",
  "— chris", "",
  "unsubscribe: {{{RESEND_UNSUBSCRIBE_URL}}}",
].join("\n");
