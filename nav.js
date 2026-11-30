// nav.js — the unified site navigation bar.
//
// self-contained: injects its own fonts/styles/markup, applies the newspeech
// text treatment to the links (poisson font swaps, char scrambles) and to the
// SVG wordmark (jitter, chroma flashes), the sticky check-up behavior (hide
// on scroll-down, reveal on scroll-up), and marks the current page.
//
// usage: <script src="nav.js"></script> anywhere in <body>. the bar is fixed;
// pages that need content to clear it offset with
// calc(<their pad> + var(--ns-nav-h, 0px)) — the var tracks live bar height.
//
// the numbered visualizer pages (N-*.html) deliberately do NOT load this:
// they are fullscreen instruments and stay chrome-free.
(function () {
  "use strict";
  if (document.getElementById("ns-top")) return; // idempotent

  const IS_HOME = /(^|\/)(index\.html)?$/.test(location.pathname);

  // the page this location highlights: any post under news/ counts as news
  // (matching by filename alone would light "texture" on /news/texture.html).
  const IN_NEWS = /\/news\/[^/]+$/.test(location.pathname);
  // same for the product pages under shop/ — they light "shop"
  const IN_SHOP = /\/shop\/[^/]+$/.test(location.pathname);
  const PAGE = IN_NEWS ? "news.html" : IN_SHOP ? "shop.html" : location.pathname.split("/").pop();
  const here = (page) => PAGE === page ? " class=\"current\"" : "";

  // pages in subdirectories (news/<slug>.html) load this as ../nav.js —
  // derive the site root from the script src so fonts + links resolve
  // from any depth.
  const src = (document.currentScript && document.currentScript.getAttribute("src")) || "nav.js";
  const ROOT = src.slice(0, src.lastIndexOf("nav.js"));

  // wordmark | links — links drive straight into the pages ("music" is the
  // current record's page, dead-ocean.html, until there's more than one); sequence is the
  // one exception (no standalone page yet — it anchors to its homepage
  // vignette). "tools" is a menu (the #ns-mega panel) holding sequence, the
  // browser tools + library + visualizers, and the plugins. socials are icons (no data-ns-link — the
  // text treatment skips them).
  const TOOL_PAGES = ["tools.html", "texture.html", "slice.html", "decay.html", "drone.html", "glitch.html", "stretch.html", "waves.html", "samples.html", "visualizers.html"];
  // "tools" is one menu now: sequence, the browser tools and the plugins.
  // it stays lit on every page in it.
  const IN_TOOLS = TOOL_PAGES.includes(PAGE) || ["plugins.html", "sequencer-readme.html", "sequence.html"].includes(PAGE);
  const SEQ_HREF = IS_HOME ? "#v-sequence" : ROOT + "index.html#v-sequence";
  const MENU = [
    { name: "sequence", href: SEQ_HREF, items: [
      ["sequence", SEQ_HREF, "the sequencer app"],
      ["readme", ROOT + "sequencer-readme.html", "how it works"],
    ] },
    { name: "tools", href: ROOT + "tools.html", wide: true, items: [
      ["texture", ROOT + "texture.html", "a loop mangler"],
      ["slice", ROOT + "slice.html", "a pattern slicer"],
      ["decay", ROOT + "decay.html", "disintegration loops"],
      ["drone", ROOT + "drone.html", "a breathing drone"],
      ["glitch", ROOT + "glitch.html", "audio destruction"],
      ["stretch", ROOT + "stretch.html", "sampler timestretch"],
      ["waves", ROOT + "waves.html", "a wave sequencer"],
      ["samples", ROOT + "samples.html", "the sample library"],
      ["visuals", ROOT + "visualizers.html", "audio-reactive visualizers"],
    ] },
    { name: "plugins", href: ROOT + "plugins.html", items: [
      ["vibe", ROOT + "plugins.html#vibe", "tape loop, repeat, reverb"],
      ["saturate", ROOT + "plugins.html#saturate", "drive into a filter"],
      ["slice", ROOT + "plugins.html#slice", "hide messages in music"],
      ["glitch", ROOT + "plugins.html#glitch", "audio destruction"],
    ] },
  ];
  const ICON_CHEV = `<svg viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M2 3.8l3 3 3-3"/></svg>`;
  const ICON_BC = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 18.5L9.5 5.5H21.5L14.5 18.5Z"/></svg>`;
  const ICON_IG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="12" cy="12" r="4.2"/><circle cx="17.2" cy="6.8" r="1.2" fill="currentColor" stroke="none"/></svg>`;
  const ICON_YT = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="2.5" y="5" width="19" height="14" rx="2"/><path d="M10 9.2v5.6l5-2.8z" fill="currentColor" stroke="none"/></svg>`;
  const ICON_DC = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M7.4 6.1Q12 5 16.6 6.1Q20.2 10.4 20.5 16.4Q18.6 17.9 16.1 18.6L15.1 16.9Q12 17.7 8.9 16.9L7.9 18.6Q5.4 17.9 3.5 16.4Q3.8 10.4 7.4 6.1Z"/><ellipse cx="9.2" cy="12.4" rx="1.3" ry="1.5" fill="currentColor" stroke="none"/><ellipse cx="14.8" cy="12.4" rx="1.3" ry="1.5" fill="currentColor" stroke="none"/></svg>`;
  const PAGES =
    `<a href="${ROOT}dead-ocean.html"${here("dead-ocean.html")} data-ns-link>music</a>` +
    `<a href="${ROOT}video.html"${here("video.html")} data-ns-link>video</a>` +
    `<a href="${ROOT}news.html"${here("news.html")} data-ns-link>news</a>` +
    `<a href="${ROOT}about.html"${here("about.html")} data-ns-link>about</a>` +
    `<a href="${ROOT}shop.html"${here("shop.html")} data-ns-link>shop</a>` +
    `<button id="ns-menu-btn" type="button"${IN_TOOLS ? " class=\"current\"" : ""} aria-expanded="false" aria-controls="ns-mega">` +
    `<span data-ns-link>tools</span><span class="ns-chev">${ICON_CHEV}</span></button>` +
    "";

  // burger breakpoint: the ~380px wordmark + the links + socials wrap below this
  const BREAK = 1100;

  const css = `
  @font-face { font-family: "zxx-sans";  src: url("${ROOT}fonts/zxx-sans.woff2")         format("woff2"); font-display: swap; }
  @font-face { font-family: "zxx-bold";  src: url("${ROOT}fonts/zxx-bold-regular.woff2") format("woff2"); font-display: swap; }
  @font-face { font-family: "zxx-noise"; src: url("${ROOT}fonts/zxx-noise.woff2")        format("woff2"); font-display: swap; }
  @font-face { font-family: "zxx-camo";  src: url("${ROOT}fonts/zxx-camo.woff2")         format("woff2"); font-display: swap; }
  @font-face { font-family: "zxx-xed";   src: url("${ROOT}fonts/zxx-xed.woff2")          format("woff2"); font-display: swap; }

  /* site-wide side gutter — pages pad with var(--ns-gutter) to stay in step */
  :root { --ns-gutter: 40px; }
  #ns-top {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    z-index: 10;
    background: #050505;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    /* the 1px line spans the full bar; the links live in a 1280 container */
    border-bottom: 1px solid rgba(255, 255, 255, 0.18);
  }
  #ns-top.nav-hidden { transform: translateY(-100%); }
  /* glass: over a page's [data-ns-glass] element (the homepage hero video) the
     bar drops its fill + rule and floats on a soft top scrim; it turns solid
     again as soon as that element scrolls out from under it. */
  #ns-top.ns-glass {
    background: linear-gradient(rgba(5, 5, 5, 0.55), rgba(5, 5, 5, 0));
    /* the gradient must span the BORDER box: sized to the padding box it
       repeats into the 1px border row, which then shows the gradient's dark
       start — a visible line under a bar that's supposed to have none. */
    background-origin: border-box;
    background-repeat: no-repeat;
    border-bottom-color: transparent;
  }
  /* glass sits on moving video, so the resting links go to true white for
     contrast (they rest at 0.5 over the solid bar). */
  #ns-top.ns-glass #ns-links a[data-ns-link],
  #ns-top.ns-glass .ns-icon { opacity: 1; }
  /* a menu open, the bar goes solid, glass or not: the tools panel (desktop)
     hangs solid black under it, and the phone menu's black meets the strip
     Safari tints from the fixed bar — a see-through bar over the video breaks
     both at the top. */
  #ns-top.ns-menu-open, #ns-top.ns-glass.ns-menu-open,
  #ns-top.ns-mega-open, #ns-top.ns-glass.ns-mega-open { background: #050505; transition: none; }
  #ns-top { transition: transform 0.28s ease, background 0.28s ease, border-color 0.28s ease; }
  #ns-links {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 32px;
    max-width: 1280px;
    margin: 0 auto;
    padding: 26px var(--ns-gutter);
    font-size: 13px;
    line-height: 18px; /* fixed in px so swapping fonts can't shift line-box height */
    letter-spacing: 0.04em;
  }
  #ns-pages {
    display: flex;
    align-items: center;
    gap: 28px;
  }
  /* the right end of the bar: page links, the bag, the burger (phones) */
  #ns-end { display: flex; align-items: center; gap: 28px; }
  /* the shop bag: an icon with a count badge once the cart has anything */
  #ns-bag { position: relative; color: #fff; display: inline-flex; }
  #ns-bag svg { width: 19px; height: 19px; }
  #ns-bag.has { opacity: 1; }
  #ns-bag-n {
    position: absolute; top: -6px; right: -9px;
    min-width: 15px; height: 15px; padding: 0 4px; box-sizing: border-box; border-radius: 8px;
    background: #fff; color: #050505; font-size: 10px; line-height: 15px; letter-spacing: 0;
    text-align: center; font-variant-numeric: tabular-nums;
  }
  #ns-bag-n[hidden] { display: none; }
  .ns-icon { opacity: 0.5; transition: opacity 120ms ease; }
  .ns-icon:hover { opacity: 1; }
  .ns-icon svg { width: 17px; height: 17px; display: block; }
  #ns-burger {
    display: none;
    background: none;
    border: 0;
    color: #fff;
    cursor: pointer;
    padding: 4px;
    opacity: 0.8;
  }
  #ns-burger svg { width: 22px; height: 22px; display: block; }

  /* ---- mobile takeover menu ---- */
  #ns-overlay {
    position: fixed;
    inset: 0;
    z-index: 30;
    background: #050505;
    display: none;
    overflow: hidden;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  #ns-overlay.open { display: block; }
  /* one pane: the link list + socials; scrolls if it doesn't fit */
  #ns-overlay .ov-pane {
    position: absolute;
    inset: 0;
    overflow-y: auto;
    -webkit-overflow-scrolling: touch;
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  /* margin:auto centers the list when it fits, scrolls when it doesn't */
  #ns-overlay .ov-list {
    margin: auto 0;
    width: 100%;
    max-width: 420px;
    padding: 72px 20px 24px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
  }
  #ns-overlay .ov-link {
    color: #fff;
    text-decoration: none;
    font-size: 20px;
    letter-spacing: 0.12em;
    padding: 12px 24px;
    opacity: 0.5;
  }
  #ns-overlay .ov-link.current { opacity: 1; }
  /* "tools" is a button that slides the takeover across to its own pane */
  #ns-overlay button.ov-link { background: none; border: 0; font-family: inherit; cursor: pointer; display: inline-flex; align-items: center; gap: 10px; }
  #ns-overlay button { -webkit-tap-highlight-color: transparent; }
  #ns-overlay .ov-more svg { width: 12px; height: 12px; display: block; transform: rotate(-90deg); }
  #ns-overlay .ov-pane { transition: transform 300ms cubic-bezier(0.2, 0.7, 0.2, 1), opacity 220ms ease; }
  #ns-overlay .ov-pane-tools { transform: translateX(100%); opacity: 0; visibility: hidden; }
  #ns-overlay.ov-sub-open .ov-pane-main { transform: translateX(-30%); opacity: 0; visibility: hidden; }
  #ns-overlay.ov-sub-open .ov-pane-tools { transform: none; opacity: 1; visibility: visible; }
  #ns-overlay .ov-pane-main, #ns-overlay .ov-pane-tools { transition: transform 300ms cubic-bezier(0.2, 0.7, 0.2, 1), opacity 220ms ease, visibility 0s linear 300ms; }
  #ns-overlay.ov-sub-open .ov-pane-tools, #ns-overlay:not(.ov-sub-open) .ov-pane-main { transition: transform 300ms cubic-bezier(0.2, 0.7, 0.2, 1), opacity 220ms ease, visibility 0s; }
  #ns-overlay .ov-back {
    position: absolute; z-index: 2; top: 10px; left: 12px;
    background: none; border: 0; color: #fff; font-family: inherit; font-size: 14px; letter-spacing: 0.12em;
    padding: 18px 12px; cursor: pointer; opacity: 0.7; display: none; align-items: center; gap: 8px;
  }
  #ns-overlay .ov-back svg { width: 12px; height: 12px; display: block; transform: rotate(90deg); }
  #ns-overlay.ov-sub-open .ov-back { display: inline-flex; }
  #ns-overlay .ov-tools { margin: auto 0; width: 100%; max-width: 420px; padding: 84px 24px 48px; display: grid; gap: 34px; }
  #ns-overlay .ov-group-head { color: #fff; opacity: 0.4; text-decoration: none; font-size: 11px; letter-spacing: 0.16em; text-transform: uppercase; display: block; margin-bottom: 10px; }
  #ns-overlay .ov-sub { display: grid; gap: 2px; }
  #ns-overlay .ov-group.wide .ov-sub { grid-template-columns: 1fr 1fr; column-gap: 16px; }
  #ns-overlay .ov-sub a { color: #fff; opacity: 0.6; text-decoration: none; font-size: 18px; letter-spacing: 0.08em; padding: 8px 0; }
  #ns-overlay .ov-sub a.current { opacity: 1; }
  /* items arrive one after another once the pane is in (--d per item) */
  #ns-overlay .ov-tools .ov-group-head, #ns-overlay .ov-tools .ov-sub a { transform: translateX(10px); opacity: 0; }
  #ns-overlay.ov-sub-open .ov-tools .ov-group-head { opacity: 0.4; transform: none; transition: opacity 260ms ease var(--d, 0ms), transform 260ms ease var(--d, 0ms); }
  #ns-overlay.ov-sub-open .ov-tools .ov-sub a { opacity: 0.6; transform: none; transition: opacity 260ms ease var(--d, 0ms), transform 260ms ease var(--d, 0ms); }
  #ns-overlay.ov-sub-open .ov-tools .ov-sub a.current { opacity: 1; }
  @media (prefers-reduced-motion: reduce) {
    #ns-overlay .ov-pane, #ns-overlay .ov-tools .ov-group-head, #ns-overlay .ov-tools .ov-sub a { transition: none !important; }
  }
  #ns-overlay .ov-close {
    position: absolute;
    z-index: 2;
    top: 10px;
    right: 12px;
    background: none;
    border: 0;
    color: #fff;
    font-family: inherit;
    font-size: 28px;
    line-height: 1;
    padding: 12px;
    cursor: pointer;
    opacity: 0.8;
  }
  #ns-overlay .ov-icons {
    flex-shrink: 0;
    display: flex;
    justify-content: center;
    gap: 36px;
    padding-bottom: 44px;
  }
  #ns-overlay .ov-icons a { color: #fff; opacity: 0.6; }
  #ns-overlay .ov-icons svg { width: 22px; height: 22px; display: block; }
  #ns-links a {
    color: #fff;
    text-decoration: none;
    display: inline-flex;
    cursor: pointer;
  }
  /* page links rest dim, current page bright; the wordmark stays bright */
  #ns-links a[data-ns-link] {
    opacity: 0.5;
    transition: opacity 120ms ease;
  }
  #ns-links a[data-ns-link]:hover { opacity: 1; }
  #ns-links a span { display: inline-block; }
  #ns-links a.current { opacity: 1; }

  /* ---- the tools menu: a button in the row, a full-width panel under the bar ---- */
  #ns-menu-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: none;
    border: 0;
    padding: 0;
    color: #fff;
    font: inherit;
    letter-spacing: inherit;
    cursor: pointer;
    opacity: 0.5;
    transition: opacity 120ms ease;
  }
  #ns-menu-btn:hover, #ns-menu-btn.current, #ns-menu-btn[aria-expanded="true"] { opacity: 1; }
  #ns-top.ns-glass #ns-menu-btn { opacity: 1; }
  #ns-menu-btn span { display: inline-block; }
  .ns-chev svg { width: 10px; height: 10px; display: block; transition: transform 160ms ease; }
  #ns-menu-btn[aria-expanded="true"] .ns-chev svg { transform: rotate(180deg); }
  /* open, the panel takes the bar's bottom rule's place: it starts a few px
     up into the bar's (empty) bottom padding, so the column heads sit on the
     line's row and the rule itself is covered */
  #ns-mega {
    position: absolute;
    top: calc(100% - 7px);
    left: 0;
    right: 0;
    background: #050505;
    border-bottom: 1px solid rgba(255, 255, 255, 0.18);
    /* closed = clipped to nothing at the bar's edge; opening wipes it down */
    visibility: hidden;
    clip-path: inset(0 0 100% 0);
    transition: clip-path 160ms ease-in, visibility 0s linear 160ms;
  }
  #ns-mega.open {
    visibility: visible;
    clip-path: inset(0 0 0 0);
    transition: clip-path 300ms cubic-bezier(0.2, 0.7, 0.2, 1), visibility 0s;
  }
  /* items arrive one after another (--d is set per item: column, then row) */
  #ns-mega .mg-head, #ns-mega .mg-item {
    transform: translateY(-6px);
    transition: opacity 120ms ease, transform 120ms ease;
  }
  #ns-mega .mg-item { opacity: 0; }
  #ns-mega .mg-head { opacity: 0; }
  #ns-mega.open .mg-head { opacity: 0.45; transform: none; transition: opacity 260ms ease var(--d, 0ms), transform 260ms ease var(--d, 0ms); }
  #ns-mega.open .mg-item { opacity: 0.55; transform: none; transition: opacity 260ms ease var(--d, 0ms), transform 260ms ease var(--d, 0ms); }
  #ns-mega.open .mg-head:hover { opacity: 1; transition-delay: 0ms; }
  #ns-mega.open .mg-item:hover, #ns-mega.open .mg-item:focus-visible, #ns-mega.open .mg-item.current { opacity: 1; transition-delay: 0ms; }
  @media (prefers-reduced-motion: reduce) {
    #ns-mega, #ns-mega.open, #ns-mega .mg-head, #ns-mega .mg-item,
    #ns-mega.open .mg-head, #ns-mega.open .mg-item { transition: none; transform: none; }
  }
  /* glass bar: the panel stays solid (links over video would be unreadable) */
  #ns-mega .mg-inner {
    max-width: 1280px;
    margin: 0 auto;
    padding: 0 var(--ns-gutter) 40px;
    display: grid;
    grid-template-columns: 1fr 2fr 1fr;
    gap: 48px;
  }
  #ns-mega .mg-head {
    display: inline-block;
    color: #fff;
    text-decoration: none;
    font-size: 11px;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    margin-bottom: 18px;
  }
  #ns-mega .mg-list { display: grid; gap: 14px; }
  #ns-mega .mg-col.wide .mg-list { grid-template-columns: 1fr 1fr; column-gap: 32px; }
  #ns-mega .mg-item { color: #fff; text-decoration: none; display: block; }
  #ns-mega .mg-item b { font-weight: normal; display: block; font-size: 13px; }
  #ns-mega .mg-item i { font-style: normal; display: block; font-size: 11px; opacity: 0.6; margin-top: 2px; }

  /* the wordmark: assets/ns-text.svg (ascii-art NEWSPEECH, ~13:1). sized by
     height; the grid column takes its width. */
  #ns-stage {
    display: block;
    flex-shrink: 0;
    user-select: none;
    -webkit-user-drag: none;
    will-change: transform;
  }
  /* the mark keeps a 30px-tall box at every width, so the bar's height never
     changes across the burger breakpoint (no layout shift). on narrow screens
     the box is width-capped and the picture letterboxes inside it, left-aligned. */
  #ns-stage img {
    display: block;
    height: 30px;
    width: auto;
    max-width: min(390px, calc(100vw - 2 * var(--ns-gutter) - 70px));
    object-fit: contain;
    object-position: left center;
  }
  #ns-stage.chroma img {
    filter: drop-shadow(-2px 0 0 #00ffff) drop-shadow(2px 0 0 #ff00ff);
  }
  /* the full link row gets cramped below BREAK — switch to burger + takeover */
  @media (max-width: ${BREAK}px) {
    #ns-pages { display: none; }
    #ns-mega { display: none !important; }
    #ns-burger { display: inline-flex; }
    #ns-end { gap: 18px; }
  }`;

  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);

  // a menu item is "here" when its page (no #anchor) is this page
  const isHere = (h) => !h.includes("#") && h.split("/").pop() === PAGE;

  const root = document.createElement("div");
  root.id = "ns-top";
  const ICON_BAG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 8h15l-1.2 12.5H5.7Z"/><path d="M8.8 8V6.6a3.2 3.2 0 0 1 6.4 0V8"/></svg>`;
  const ICON_BURGER = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M3 6.5h18M3 12h18M3 17.5h18"/></svg>`;
  root.innerHTML =
    `<nav id="ns-links">` +
    `<a id="ns-stage" href="${ROOT}index.html" aria-label="newspeech"><img src="${ROOT}assets/ns-text.svg" alt="" draggable="false"></a>` +
    `<div id="ns-end"><div id="ns-pages">${PAGES}</div>` +
    `<a id="ns-bag" class="ns-icon" href="${ROOT}shop.html?cart" aria-label="cart">${ICON_BAG}<span id="ns-bag-n" hidden></span></a>` +
    `<button id="ns-burger" aria-label="menu" aria-expanded="false">${ICON_BURGER}</button></div></nav>` +
    `<div id="ns-mega"><div class="mg-inner">` +
    MENU.map((g, c) =>
      `<div class="mg-col${g.wide ? " wide" : ""}"><a class="mg-head" href="${g.href}" style="--d:${60 + c * 40}ms">${g.name} →</a><div class="mg-list">` +
      g.items.map(([n, h, d], r) => `<a class="mg-item${isHere(h) ? " current" : ""}" href="${h}" style="--d:${110 + c * 40 + r * 28}ms"><b>${n}</b><i>${d}</i></a>`).join("") +
      `</div></div>`).join("") +
    `</div></div>`;
  document.body.insertBefore(root, document.body.firstChild);

  // ---- the bag: count from the cart in localStorage (newspeech.cart, kept by
  // shop.js). shop pages open the cart window in place; elsewhere it links to
  // shop.html?cart, which opens it there. shop.js sends "newspeech:cart" on
  // every change; "storage" catches other tabs.
  const bag = document.getElementById("ns-bag");
  const bagN = document.getElementById("ns-bag-n");
  function setBag(n) {
    bagN.hidden = !n;
    bagN.textContent = n > 99 ? "99+" : String(n);
    bag.classList.toggle("has", n > 0);
    bag.setAttribute("aria-label", n ? `cart, ${n} item${n === 1 ? "" : "s"}` : "cart");
  }
  function storedCount() {
    try {
      const raw = JSON.parse(localStorage.getItem("newspeech.cart") || "[]");
      return Array.isArray(raw) ? raw.reduce((n, l) => n + (Number(l && l.qty) || 0), 0) : 0;
    } catch (_) { return 0; }
  }
  setBag(storedCount());
  window.addEventListener("newspeech:cart", (e) => setBag(e.detail.count));
  window.addEventListener("storage", (e) => { if (e.key === "newspeech.cart") setBag(storedCount()); });
  bag.addEventListener("click", (e) => {
    if (window.NewspeechShop) { e.preventDefault(); window.NewspeechShop.openCart(); }
  });

  // ---- mobile takeover: links centered, socials at the bottom ----
  // plain links (no data-ns-link): the scramble treatment locks char widths
  // at startup, and these are display:none then — they'd measure as 0.
  const cur = (page) => PAGE === page ? " current" : "";
  const overlay = document.createElement("div");
  overlay.id = "ns-overlay";
  overlay.innerHTML =
    `<button class="ov-close" aria-label="close">×</button>` +
    `<button class="ov-back" type="button" aria-label="back to the menu">${ICON_CHEV}<span>back</span></button>` +
    `<div class="ov-pane ov-pane-main">` +
    `<div class="ov-list">` +
    `<a class="ov-link${cur("dead-ocean.html")}" href="${ROOT}dead-ocean.html">music</a>` +
    `<a class="ov-link${cur("video.html")}" href="${ROOT}video.html">video</a>` +
    `<a class="ov-link${cur("news.html")}" href="${ROOT}news.html">news</a>` +
    `<a class="ov-link${cur("about.html")}" href="${ROOT}about.html">about</a>` +
    `<a class="ov-link${cur("shop.html")}" href="${ROOT}shop.html">shop</a>` +
    `<button class="ov-link ov-more${IN_TOOLS ? " current" : ""}" type="button" aria-expanded="false">tools${ICON_CHEV}</button>` +
    `</div>` +
    `<div class="ov-icons">` +
    `<a href="https://newspeech.bandcamp.com" target="_blank" rel="noopener noreferrer" aria-label="bandcamp">${ICON_BC}</a>` +
    `<a href="https://www.instagram.com/newspeechsound" target="_blank" rel="noopener noreferrer" aria-label="instagram">${ICON_IG}</a>` +
    `<a href="https://www.youtube.com/@newspeechsound" target="_blank" rel="noopener noreferrer" aria-label="youtube">${ICON_YT}</a>` +
    `<a href="https://discord.gg/GgGSXK3WT" target="_blank" rel="noopener noreferrer" aria-label="discord">${ICON_DC}</a>` +
    `</div>` +
    `</div>` +
    // the tools pane: sequence, the browser tools, the plugins
    `<div class="ov-pane ov-pane-tools" aria-label="tools"><div class="ov-tools">` +
    (() => {
      let d = 60;
      return MENU.map((g) => {
        const head = `<a class="ov-group-head" href="${g.href}" style="--d:${d}ms">${g.name} →</a>`;
        d += 40;
        const items = g.items.map(([n, h]) => { const a = `<a class="${isHere(h) ? "current" : ""}" href="${h}" style="--d:${d}ms"><span>${n}</span></a>`; d += 24; return a; }).join("");
        return `<div class="ov-group${g.wide ? " wide" : ""}">${head}<div class="ov-sub">${items}</div></div>`;
      }).join("");
    })() +
    `</div></div>`;
  document.body.appendChild(overlay);

  const burger = document.getElementById("ns-burger");
  const moreBtn = overlay.querySelector(".ov-more");
  function setSub(on) {
    overlay.classList.toggle("ov-sub-open", on);
    moreBtn.setAttribute("aria-expanded", String(on));
    if (on) {
      overlay.querySelector(".ov-pane-tools").scrollTop = 0;
      scrambleIn(overlay.querySelectorAll(".ov-tools .ov-sub a span"));
    }
  }
  moreBtn.addEventListener("click", () => setSub(true));
  overlay.querySelector(".ov-back").addEventListener("click", () => setSub(false));
  function setMenuOpen(open) {
    if (!open) setSub(false);
    overlay.classList.toggle("open", open);
    root.classList.toggle("ns-menu-open", open);
    burger.setAttribute("aria-expanded", String(open));
    // lock page scroll behind the takeover (scroll-snap lives on <html>)
    document.documentElement.style.overflow = open ? "hidden" : "";
  }
  burger.addEventListener("click", () => setMenuOpen(true));
  overlay.querySelector(".ov-close").addEventListener("click", () => setMenuOpen(false));
  overlay.addEventListener("click", (e) => { if (e.target.closest("a")) setMenuOpen(false); });
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !overlay.classList.contains("open")) return;
    if (overlay.classList.contains("ov-sub-open")) setSub(false); else setMenuOpen(false);
  });
  window.addEventListener("resize", () => { if (window.innerWidth > BREAK) setMenuOpen(false); });

  // ---- tools menu: hover opens it (with a grace period to cross into the
  // panel), click toggles it, Esc / outside click / scrolling away closes ----
  const menuBtn = document.getElementById("ns-menu-btn");
  const mega = document.getElementById("ns-mega");
  let menuTimer = null;
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  function setMega(open) {
    clearTimeout(menuTimer);
    const was = mega.classList.contains("open");
    mega.classList.toggle("open", open);
    root.classList.toggle("ns-mega-open", open);
    menuBtn.setAttribute("aria-expanded", String(open));
    if (open && !was) scrambleIn(mega.querySelectorAll(".mg-item b"));
  }
  // on open, each item name resolves out of scramble glyphs as it fades in —
  // the links' ambient scramble, run once, left to right
  function scrambleIn(nodes) {
    if (reduceMotion) return;
    nodes.forEach((b) => {
      const word = b.dataset.word || (b.dataset.word = b.textContent);
      clearTimeout(b._scr);
      const start = parseFloat(b.parentElement.style.getPropertyValue("--d")) || 0;
      let shown = 0;
      const tick = () => {
        b.textContent = word.slice(0, shown) +
          [...word.slice(shown)].map(() => SCRAMBLE_CHARS[(Math.random() * SCRAMBLE_CHARS.length) | 0]).join("");
        if (shown++ < word.length) b._scr = setTimeout(tick, 34);
      };
      b.textContent = [...word].map(() => SCRAMBLE_CHARS[(Math.random() * SCRAMBLE_CHARS.length) | 0]).join("");
      b._scr = setTimeout(tick, start);
    });
  }
  const canHover = window.matchMedia("(hover: hover)").matches;
  menuBtn.addEventListener("click", () => setMega(!mega.classList.contains("open")));
  if (canHover) {
    const enter = () => { clearTimeout(menuTimer); setMega(true); };
    const leave = () => { clearTimeout(menuTimer); menuTimer = setTimeout(() => setMega(false), 220); };
    menuBtn.addEventListener("mouseenter", enter);
    menuBtn.addEventListener("mouseleave", leave);
    mega.addEventListener("mouseenter", () => clearTimeout(menuTimer));
    mega.addEventListener("mouseleave", leave);
  }
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#ns-menu-btn, #ns-mega")) setMega(false);
  });
  mega.addEventListener("click", (e) => { if (e.target.closest("a")) setMega(false); });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && mega.classList.contains("open")) { setMega(false); menuBtn.focus(); }
  });

  // ---- glass over [data-ns-glass] (see the css) ----
  // nav.js runs at the top of <body>, before the page's sections exist — so
  // the element is looked up lazily, and again once the DOM has parsed.
  let glassEl = null;
  function syncGlass() {
    if (!glassEl) glassEl = document.querySelector("[data-ns-glass]");
    if (!glassEl) return;
    const r = glassEl.getBoundingClientRect();
    root.classList.toggle("ns-glass", r.bottom > root.offsetHeight);
  }
  window.addEventListener("scroll", syncGlass, { passive: true });
  window.addEventListener("resize", syncGlass);
  document.addEventListener("DOMContentLoaded", syncGlass);
  syncGlass();

  // ---- live bar height → --ns-nav-h (wrapping changes it on mobile) ----
  function syncHeight() {
    document.documentElement.style.setProperty("--ns-nav-h", root.offsetHeight + "px");
  }
  window.addEventListener("resize", syncHeight);
  syncHeight();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(syncHeight);

  // ---- sticky check-up: hide on scroll-down, reveal on scroll-up ----
  // 6px dead-zone so snap-scroll jitter doesn't flicker the bar; always
  // visible near the very top. no-op on non-scrolling pages.
  let lastScrollTop = window.scrollY;
  window.addEventListener("scroll", () => {
    const y = window.scrollY;
    const delta = y - lastScrollTop;
    if (Math.abs(delta) < 6) return;
    if (y < 80) root.classList.remove("nav-hidden");
    else root.classList.toggle("nav-hidden", delta > 0);
    if (delta > 0) setMega(false);
    lastScrollTop = y;
  }, { passive: true });

  // ================= text treatment =================
  // a compact copy of the homepage hero treatment, scoped to the bar. the
  // intensity envelope here is local (slow LFO + mouse activity) so the bar
  // behaves identically on pages without the hero's audio/visual envelope.

  let mouseActivity = 0;
  let lastMX = -10000, lastMY = -10000;
  window.addEventListener("mousemove", (e) => {
    const dist = Math.hypot(e.clientX - lastMX, e.clientY - lastMY);
    lastMX = e.clientX;
    lastMY = e.clientY;
    mouseActivity = Math.min(1, mouseActivity + dist * 0.004);
  });

  function intensity() {
    const t = performance.now();
    const sum = 0.5
      + 0.25 * Math.sin(t / 17000)
      + 0.18 * Math.sin(t / 31000)
      + 0.12 * Math.sin(t / 47000);
    return Math.max(0, Math.min(1, sum + mouseActivity * 0.4));
  }

  function poisson(rateFn, fire) {
    (function step() {
      const ratePerMs = Math.max(0.0001, rateFn()) / 1000;
      const wait = -Math.log(1 - Math.random()) / ratePerMs;
      setTimeout(() => { fire(); step(); }, wait);
    })();
  }

  // ---- wordmark: the SVG jitters as one piece and takes the chroma flash.
  // (per-character font swaps need live text — they live on in the links.)
  const stage = document.getElementById("ns-stage");
  let stageHover = 0;
  const JITTER_X = 3; // nav-scale: keep jitter inside the bar
  poisson(
    () => 0.030 + 0.270 * intensity() + 0.8 * stageHover,
    () => {
      const boost = 1 + 2 * stageHover;
      const jx = (Math.random() * 2 - 1) * JITTER_X * boost;
      stage.style.transform = `translateX(${jx.toFixed(1)}px)`;
      setTimeout(() => { stage.style.transform = ""; }, 80 + Math.random() * 140);
    }
  );

  function chroma(ms) {
    stage.classList.add("chroma");
    setTimeout(() => stage.classList.remove("chroma"), ms);
  }
  poisson(
    () => 0.05 + 0.95 * intensity() + 1.5 * stageHover,
    () => chroma(80 + Math.random() * 80)
  );

  // cursor proximity: near the wordmark the jitter and chroma run hotter
  const HOVER_RADIUS = 160;
  function updateHover() {
    const r = stage.getBoundingClientRect();
    const cx = Math.max(r.left, Math.min(r.right, lastMX));
    const dist = Math.hypot(cx - lastMX, r.top + r.height / 2 - lastMY);
    stageHover = dist < HOVER_RADIUS ? 1 - dist / HOVER_RADIUS : 0;
  }

  let lastT = performance.now();
  requestAnimationFrame(function loop(t) {
    const dt = (t - lastT) / 1000;
    lastT = t;
    mouseActivity = Math.max(0, mouseActivity - 1.2 * dt);
    updateHover();
    requestAnimationFrame(loop);
  });

  // ---- links: font cycle on hover + ambient char scrambles ----
  const LINK_FONT_CYCLE = ["zxx-sans", "zxx-noise", "zxx-camo", "zxx-xed"];
  const LINK_CYCLE_MS = 80;
  const SCRAMBLE_CHARS = "#*/\\_+=~<>.,:;|?!@$%^&-";

  // lock each char slot to its max width across the cycled variants so the
  // link box can't flex while fonts swap. measuring requires layout: below
  // the burger breakpoint #ns-pages is display:none and every char measures
  // 0 — locking then would freeze the links at zero width. so lock lazily,
  // per group, whenever a group is actually rendered (desktop row on first
  // desktop layout).
  const deskMq = window.matchMedia(`(min-width: ${BREAK + 1}px)`);
  const lockables = []; // { spans, locked }
  function lockLinkWidths() {
    for (const group of lockables) {
      if (group.locked) continue;
      const spans = group.spans;
      if (!spans.length || spans[0].offsetParent === null) continue; // not rendered
      group.locked = true;
      for (const s of spans) {
        let maxW = s.getBoundingClientRect().width;
        for (const fam of LINK_FONT_CYCLE) {
          s.style.fontFamily = `"${fam}", monospace`;
          const w = s.getBoundingClientRect().width;
          if (w > maxW) maxW = w;
        }
        s.style.fontFamily = "";
        s.style.width = `${(Math.ceil(maxW * 10) / 10).toFixed(1)}px`;
      }
    }
  }
  if (deskMq.addEventListener) deskMq.addEventListener("change", lockLinkWidths);

  async function setupLinks() {
    if (document.fonts && document.fonts.load) {
      await Promise.all(LINK_FONT_CYCLE.map((fam) => document.fonts.load(`13px "${fam}"`)));
    }
    document.querySelectorAll("[data-ns-link]").forEach((link) => {
      const txt = link.textContent;
      link.textContent = "";
      const charSpans = [...txt].map((ch) => {
        const s = document.createElement("span");
        const display = ch === " " ? " " : ch;
        s.textContent = display;
        s.dataset.original = display;
        s.style.display = "inline-block";
        s.style.textAlign = "center";
        link.appendChild(s);
        return s;
      });

      lockables.push({ spans: charSpans, locked: false });

      const idx = charSpans.map(() => (Math.random() * LINK_FONT_CYCLE.length) | 0);
      let timer = null;
      link.addEventListener("mouseenter", () => {
        if (timer) return;
        timer = setInterval(() => {
          for (let i = 0; i < charSpans.length; i++) {
            idx[i] = (idx[i] + 1) % LINK_FONT_CYCLE.length;
            charSpans[i].style.fontFamily = `"${LINK_FONT_CYCLE[idx[i]]}", monospace`;
          }
        }, LINK_CYCLE_MS);
      });
      link.addEventListener("mouseleave", () => {
        clearInterval(timer);
        timer = null;
        for (const s of charSpans) s.style.fontFamily = "";
      });

      poisson(
        () => 0.1 + 0.15 * intensity(),
        () => {
          if (link._scrambling) return;
          const targets = charSpans.filter((s) => s.dataset.original.trim() !== "" && Math.random() < 0.55);
          if (!targets.length) return;
          link._scrambling = true;
          let cycles = 2 + ((Math.random() * 3) | 0);
          (function tick() {
            if (cycles-- <= 0) {
              for (const s of targets) s.textContent = s.dataset.original;
              link._scrambling = false;
              return;
            }
            for (const s of targets) {
              s.textContent = SCRAMBLE_CHARS[(Math.random() * SCRAMBLE_CHARS.length) | 0];
            }
            setTimeout(tick, 50 + Math.random() * 60);
          })();
        }
      );
    });
    lockLinkWidths(); // hidden groups skip; the mq listener retries
  }
  setupLinks();

  // pages can flash the wordmark (the homepage's click-punch uses this)
  window.NSNav = { chroma };

  // the site footer rides along with the nav (footer.js)
  const foot = document.createElement("script");
  foot.src = ROOT + "footer.js";
  document.head.appendChild(foot);
})();
