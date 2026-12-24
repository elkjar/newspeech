import { Midi } from "./midi.js";
import { makeDriver, TRANSPORTS, OUT_ONLY } from "./drivers.js";
import { APP, invoke, appVersion } from "./tauri.js";
import { createKnob } from "./knob.js";
import { LaunchpadKeys, SCALES, NOTE_NAMES } from "./launchpad.js";

const $ = (s, el = document) => el.querySelector(s);
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v != null && v !== false) el.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k != null) el.append(k);
  return el;
};
const LS = "rack.";
const lsGet = (k, d) => { try { return localStorage.getItem(LS + k) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(LS + k, v); } catch {} };

const NOTE = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const KEYS = { a: 0, w: 1, s: 2, e: 3, d: 4, f: 5, t: 6, g: 7, y: 8, h: 9, u: 10, j: 11, k: 12 };

const midi = new Midi();
let schema = null, layout = null, driver = null, byKey = new Map();
let values = {};          // live patch
let saved = {};           // last loaded/saved — the A/B reference + changed markers
let compareSnapshot = null;
let undo = [], redo = [];
let pending = new Map();  // coalesced live sends
let octave = 4;
let mutAmt = Number(lsGet("mutate", "15"));
const mutateAmount = () => mutAmt / 100;
let cur = { bank: 0, prog: 0 }, scanning = false;

// every on-screen control registers the param keys it shows; setValue fans out
const registry = new Map(); // key → Set<{ update(v), flash?(), changed?(on) }>
const register = (key, ctl) => { (registry.get(key) || registry.set(key, new Set()).get(key)).add(ctl); return () => registry.get(key)?.delete(ctl); };

// per-synth MIDI channel; a schema can set its factory default (D-110 part 1 = ch 2)
const channel = () => Number(lsGet(`${schema.id}.ch`, String(schema.defaultChannel ?? 1))) - 1;
// units with two pages (JV-1080 patch / performance): the second device names the first
// in modeOf, shares its MIDI ports (portsOf) and only the first shows in the rack
const devOf = (id) => devices.find((d) => d.id === id);
const portId = (id) => devOf(id)?.portsOf || id;
const baseOf = (id) => devOf(id)?.modeOf || id;
const modeRank = (d) => d.modeOrder ?? (d.modeOf ? 1 : 0);
const family = (id) => devices.filter((d) => d.id === baseOf(id) || d.modeOf === baseOf(id)).sort((a, b) => modeRank(a) - modeRank(b));
const lastMode = (id) => { const m = lsGet(`${baseOf(id)}.mode`, ""); return family(id).some((d) => d.id === m) ? m : id; };
// performance pages: the part the test note, keyboard in and save instrument use
let selPart = 1, selectPart = () => {};
// drums pages (schema.keyRange): the key every group edits; picked on the key strip or by playing it
let selKey = null, selectKey = () => {};
const inKeys = (n) => schema?.keyRange && n >= schema.keyRange[0] && n <= schema.keyRange[1];
const status = (msg, err = false) => { const s = $("#status"); s.textContent = msg; s.classList.toggle("err", err); };

// ---------- formatting ----------
const isName = (p) => p.display === "char" || p.display === "ascii";
function fmt(p, v) {
  if (v == null) return "—";
  if (p.options) {
    const o = p.options[v - p.min] ?? v, on = p.optionNames;
    const nm = on && v >= on.from && v <= on.to ? patchNames()[`${on.bank}-${v - on.from}`] : null;
    return nm ? `${o} ${nm}` : o;
  }
  if (p.display === "note") return NOTE[v % 12] + (Math.floor(v / 12) + (schema.noteOctaveBase ?? 0));
  if (p.display === "wave") return waveName(p, v);
  if (isName(p)) return String.fromCharCode(v);
  if (p.display === "paramIndex") return schema.params.find((q) => (q.sysexIndex ?? q.nrpn) === v)?.name ?? "—";
  if (p.display === "seqStep") return v === 126 ? "reset" : v === 127 ? "rest" : String(v);
  const n = v + (p.valueOffset || 0);
  return p.display === "bipolar" && n > 0 ? "+" + n : String(n);
}

// JV-style wave numbers: the name depends on the tone's wave group + bank id
function waveName(p, v) {
  const wl = p.waveLookup, num = String(v + (p.valueOffset || 0)).padStart(3, "0");
  if (!wl || values[wl.groupKey] !== 0) return "#" + num;       // PCM / EXP: number only
  const bank = values[wl.groupIdKey] === 1 ? "INT-A" : values[wl.groupIdKey] === 2 ? "INT-B" : null;
  const name = bank && schema.waves?.[bank]?.[v];
  return name ? `${bank.slice(-1)}${num} ${name}` : "#" + num;
}
const clamp = (p, v) => Math.max(p.min, Math.min(p.max, Math.round(v)));

// ---------- state ----------
const snapshot = () => ({ ...values });
function commitUndo(before) {
  if (JSON.stringify(before) === JSON.stringify(values)) return;
  undo.push(before); if (undo.length > 300) undo.shift(); redo = [];
}
let gestureBefore = null;
const begin = () => { gestureBefore ??= snapshot(); };
const end = () => { if (gestureBefore) commitUndo(gestureBefore); gestureBefore = null; };

function setValue(p, v, { send = true, from = "ui" } = {}) {
  v = clamp(p, v);
  // params that share a budget (JV voice reserves: 64 across the 16 parts) — the unit
  // refuses an edit past it, so the control stops there instead
  if (p.sum && from === "ui") {
    const others = schema.params.reduce((t, q) => t + (q.sum === p.sum && q !== p ? values[q.key] || 0 : 0), 0);
    v = Math.max(p.min, Math.min(v, schema.sums[p.sum] - others));
  }
  values[p.key] = v;
  const changed = saved[p.key] != null && saved[p.key] !== v;
  for (const c of registry.get(p.key) || []) {
    c.update(v);
    c.changed?.(changed);
    if (from === "synth") c.flash?.();
  }
  if (isName(p)) renderName();
  if (from !== "load" && !isName(p)) showLast(p, v);
  if (send) { pending.set(p.key, p); schedule(); touched.set(p.key, performance.now()); }
  // driver-state params (Emax edit key) retarget the editor: read what's there now
  if (send && p.msg === "local") { clearTimeout(rereadTimer); rereadTimer = setTimeout(getFromSynth, 400); }
  if (schema.takeover) { clearTimeout(liveTimer); liveTimer = setTimeout(() => lsSet(`${schema.id}.live`, JSON.stringify(values)), 300); }
}
let rereadTimer = null, liveTimer = null;
// last time edit itself changed each param: units with soft thru (PRO-800) bounce every
// CC straight back, and mid-drag those echoes would yank the knob to an older value
const touched = new Map();
const ECHO_MS = 400;

let raf = 0;
function schedule() {
  if (raf) return;
  raf = requestAnimationFrame(() => {
    raf = 0;
    // slow units (JV: 20 ms between messages) — hold the latest values until the
    // queue drains instead of piling up a backlog behind a knob drag
    if (midi.drainMs() > (schema.gapMs ?? 2) * 2) return schedule();
    for (const [k, p] of pending) driver.sendParam(p, values[k]);
    pending.clear();
  });
}

function applyAll(next, { send = true } = {}) {
  for (const p of schema.params) if (next[p.key] != null) setValue(p, next[p.key], { send: false, from: "load" });
  if (send) driver.sendPatch(values);
}

// knob labels show the value on hover/drag; the help line under the program bar
// says what the control does and where it lives on the unit (params with note/panel)
function showLast(p, v) {
  const el = $("#help");
  if (!el || !p || !(p.note || p.panel)) return;
  el.replaceChildren(...[h("b", {}, p.name), " ", fmt(p, v),
    p.panel ? h("span", { class: "hpanel" }, "on the unit: " + p.panel) : null,
    p.note ? h("span", {}, p.note) : null].filter((k) => k != null));
}

// ---------- name ----------
const nameParams = () => schema.params.filter(isName);
const nameString = () => nameParams().map((p) => String.fromCharCode(values[p.key] ?? 32)).join("").trimEnd();
function renderName() { const el = $("#pname"); if (el && document.activeElement !== el) el.value = nameString(); }
function setName(str) {
  nameParams().forEach((p, i) => {
    const c = (str[i] ?? " ").charCodeAt(0);
    setValue(p, c >= 32 && c <= 126 ? c : 32);
  });
}

// ---------- variation ----------
function randomize(params, amount = 1) {
  const before = snapshot();
  for (const p of params) {
    if (isName(p) || p.norandom || p.notInPatch || p.display === "paramIndex") continue;
    const span = p.max - p.min;
    let v;
    if (amount >= 1) v = p.min + Math.random() * (span + 1);
    else if (p.options || span <= 1) { if (Math.random() > amount * 0.5) continue; v = p.min + Math.random() * (span + 1); }
    else v = (values[p.key] ?? p.min) + (Math.random() * 2 - 1) * span * amount * 0.5;
    v = Math.floor(v >= p.max ? p.max : v);
    if (p.skip?.includes(v)) v = values[p.key] ?? p.min; // values the unit ignores (JV-2080 TAP-SYNC)
    setValue(p, v, { send: false, from: "load" });
  }
  driver.sendPatch(values);
  setStale(false); // every value just went out: the knobs describe the sound again
  commitUndo(before);
}

// ---------- faceplate ----------
const fill = (tpl, vars) => tpl.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? `{${k}}`);

// if the device ships no layout, derive a plain one from its groups
function autoLayout() {
  const groups = schema.groups || [...new Set(schema.params.map((p) => p.group))].map((id) => ({ id, name: id }));
  return { rows: [{ id: "all", groups: groups
    .map((g) => ({ title: g.name, controls: schema.params.filter((p) => p.group === g.id && !isName(p)).map((p) => ({ k: p.key, label: p.name })) }))
    .filter((s) => s.controls.length) }] };
}

const sharedSelects = new Map(); // shared id → Set<(label) => void>

function renderFaceplate() {
  registry.clear();
  sharedSelects.clear();
  const root = $("#face"); root.replaceChildren();
  for (const row of layout.rows) {
    const rowEl = h("div", { class: `frow frow-${row.id}` });
    if (row.parts) rowEl.append(renderParts(row));
    else if (row.keys) rowEl.append(renderKeys(row));
    else for (const g of row.groups) rowEl.append(renderGroup(g));
    root.append(rowEl);
  }
}

// a multitimbral unit's parts as a table: one line per part, the row's controls are
// templates over {n}. Clicking a line selects that part — the test note, keyboard in and
// save instrument then use its channel
function renderParts(row) {
  const n = schema.partCount || 16;
  const lines = [];
  const head = h("div", { class: "phead" }, h("span", { class: "pcol col-part" }, "part"),
    ...row.controls.map((c) => h("span", { class: `pcol col-${c.col || "k"}` }, c.label)));
  const body = h("div", { class: "pbody" });
  for (let i = 1; i <= n; i++) {
    const sub = (k) => k.replace("{n}", i);
    const line = renderGroup({ part: i, controls: row.controls.map((c) => ({ ...c, k: c.k && sub(c.k), keys: c.keys?.map(sub) })) });
    lines.push(line); body.append(line);
  }
  const mark = () => lines.forEach((l, i) => l.classList.toggle("sel", i + 1 === selPart));
  selectPart = (i) => { if (i === selPart) return; selPart = i; lsSet(`${schema.id}.part`, String(i)); mark(); };
  mark();
  // budget shared by every part (voice reserves): the running total in the legend
  const total = h("span", { class: "ptotal" });
  const sums = Object.entries(schema.sums || {});
  for (const [name, max] of sums) {
    const ps = schema.params.filter((p) => p.sum === name);
    const draw = () => { const t = ps.reduce((a, p) => a + (values[p.key] || 0), 0); total.textContent = ` · ${t} of ${max} ${schema.sumLabel || "voices"} reserved`; };
    ps.forEach((p) => register(p.key, { update: draw }));
    draw();
  }
  return h("fieldset", { class: "grp parts" }, h("legend", {}, row.title || "parts", total), head, body);
}

// the param naming a drum key's sound (JV: its wave; D-110: its tone)
const keyWave = (n) => (schema.keyWave || "k{n}WaveNumber").replace("{n}", n);
// a drum kit's keys as a strip (B1–E7 on the JV): click one to edit and hear it. Every group
// below shares the "key" select, so picking here retargets them all
function renderKeys(row) {
  const [lo, hi] = schema.keyRange, marks = schema.keyMarks || {};
  const shared = "key", selK = `${schema.id}.sel.@${shared}`;
  selKey = Number(lsGet(selK, "36"));
  if (!(selKey >= lo && selKey <= hi)) selKey = Math.min(hi, Math.max(lo, 36));
  const name = h("b", { class: "kname" }), wave = h("span", { class: "kwave" });
  const strip = h("div", { class: "kstrip" });
  const btns = new Map();
  for (let n = lo; n <= hi; n++) {
    const black = [1, 3, 6, 8, 10].includes(n % 12);
    const p = byKey.get(`k${n}Switch`) || byKey.get(keyWave(n));
    const b = h("button", { class: `kkey${black ? " blk" : ""}`, title: `${fmt({ display: "note" }, n)}${marks[n] ? ` · ${marks[n]}` : ""}`,
      onpointerdown: (e) => { e.preventDefault(); selectKey(n); noteOn(`strip`, n, 100); },
      onpointerup: () => noteOff("strip"), onpointerleave: () => noteOff("strip") },
      n % 12 === 0 ? h("span", { class: "koct" }, fmt({ display: "note" }, n)) : null,
      marks[n] ? h("span", { class: "kmark" }, marks[n]) : null);
    const isOff = (v) => (p?.key === keyWave(n) ? schema.keyOffValue != null && v === schema.keyOffValue : v === 0);
    if (p) register(p.key, { update: (v) => b.classList.toggle("off", isOff(v)) }), b.classList.toggle("off", isOff(values[p.key]));
    btns.set(n, b); strip.append(b);
  }
  // the selected key's name + wave, kept current as its wave changes
  let unbind = [];
  const describe = () => {
    name.textContent = fmt({ display: "note" }, selKey) + (marks[selKey] ? ` · ${marks[selKey]}` : "");
    const wp = byKey.get(keyWave(selKey)), on = values[`k${selKey}Switch`] !== 0 && !(schema.keyOffValue != null && values[keyWave(selKey)] === schema.keyOffValue);
    wave.textContent = !on ? "off" : wp && values[wp.key] != null ? fmt(wp, values[wp.key]) : "";
  };
  const watch = () => {
    unbind.forEach((u) => u());
    unbind = [...new Set([keyWave(selKey), `k${selKey}WaveGroup`, `k${selKey}WaveGroupId`, `k${selKey}Switch`])].map((k) => register(k, { update: describe }));
  };
  selectKey = (n) => {
    if (!inKeys(n) || n === selKey) return;
    btns.get(selKey)?.classList.remove("sel");
    selKey = n; lsSet(selK, String(n));
    btns.get(n)?.classList.add("sel");
    for (const fn of sharedSelects.get(shared) || []) fn(String(n));
    watch(); describe();
  };
  btns.get(selKey)?.classList.add("sel");
  lsSet(selK, String(selKey));
  watch(); describe();
  return h("fieldset", { class: "grp keys" }, h("legend", {}, row.title || "keys", " · ", name, " ", wave), strip);
}

// the unit's other page's program names (the JV patch page reads them): { "bank-prog": name }
function patchNames() { try { return JSON.parse(lsGet(`${baseOf(schema.id)}.names`, "{}")); } catch { return {}; } }
// a program's name in one of the schema's part-bank lists: its own names, or the unit's other page's
const bankName2 = (b, k) => b?.names?.[k] ?? (b?.namesFrom != null ? patchNames()[`${b.namesFrom}-${k}`] : null) ?? null;
// a part's patch as the schema's bank list knows it (null bank = card / expansion number)
function partPatch(n) {
  const list = (n === schema.rhythmPart ? schema.rhythmBanks : schema.patchBanks) || [];
  const num = values[`p${n}Number`], b = list.find((x) => x.group === values[`p${n}Group`] && x.id === values[`p${n}GroupId`]) || null;
  return { list, b, num, name: bankName2(b, num), label: b ? `${b.label} · ${String(num + 1).padStart(3, "0")}` : `#${String(num + 1).padStart(3, "0")}` };
}

// a bordered group: legend in the border, one cell per control, label under each
function renderGroup(g) {
  const cells = h("div", { class: "cells" });
  const el = g.part
    ? h("div", { class: "partrow", "data-part": g.part, onpointerdown: () => selectPart(g.part) },
      h("button", { class: "pnum", title: g.part === schema.rhythmPart ? `${schema.rhythmLabel ? "rhythm part" : `part ${g.part}`} — rhythm (drum kit)` : `part ${g.part} — click to play it` },
        g.part === schema.rhythmPart && schema.rhythmLabel ? schema.rhythmLabel : String(g.part).padStart(2, "0"), g.part === schema.rhythmPart ? h("i", {}, "rhy") : null), cells)
    : h("fieldset", { class: "grp" }, h("legend", {}, g.title), cells);

  const opts = g.select?.options || [{ label: "", vars: {} }];
  // select.shared links every group with the same id (the JV's tone 1–4)
  const shared = g.select?.shared;
  const selKey = shared ? `${schema.id}.sel.@${shared}` : `${schema.id}.sel.${g.title}`;
  let current = lsGet(selKey, opts[0].label);
  if (current !== g.select?.all && !opts.some((o) => o.label === current)) current = opts[0].label;
  let unbind = [];

  // the params a template key resolves to for the current select (several when "all")
  const resolve = (tpl) => {
    const chosen = current === g.select?.all ? opts : [opts.find((o) => o.label === current)];
    return [...new Set(chosen.map((o) => fill(tpl, o.vars)))].map((k) => byKey.get(k)).filter(Boolean);
  };
  const stepKeys = (c) => Array.from({ length: c.count }, (_, i) => c.k.replace("{i}", i + 1));
  const groupParams = () => g.controls.flatMap((c) => !c.k && !c.keys ? [] : c.keys ? c.keys.flatMap(resolve)
    : c.count ? stepKeys(c).flatMap(resolve) : resolve(c.k));

  if (!g.part) el.append(h("div", { class: "grptools" },
    h("button", { title: "randomize this group (the copy selected)", onclick: () => randomize(groupParams()) }, "rand"),
    h("button", { title: "nudge this group by the mutate amount", onclick: () => randomize(groupParams(), mutateAmount()) }, "mut")));

  function build() {
    unbind.forEach((u) => u()); unbind = [];
    cells.replaceChildren();
    for (const c of g.controls) {
      const add = (node) => { if (c.col) node.classList.add(`col-${c.col}`); cells.append(node); };
      if (c.only && !c.only.includes(current)) { add(offCell(c)); continue; }
      if (c.as === "select") { add(selectCell()); continue; }
      if (c.as === "env") { add(envCell(c, c.keys.map((k) => resolve(k)[0]).filter(Boolean))); continue; }
      if (c.as === "steps") { add(stepsCell(c, stepKeys(c).map((k) => resolve(k)[0]).filter(Boolean))); continue; }
      if (c.as === "patch") {
        const pk = c.keys.map((k) => resolve(k)[0]).filter(Boolean);
        add(pk.length ? patchCell(c, pk) : h("div", { class: "cell emptycell" }, g.part === schema.rhythmPart ? h("span", { class: "rhynote" }, "rhythm setup") : null));
        continue;
      }
      const ps = resolve(c.k);
      if (ps.length) add(control(c, ps));
      else if (g.part) add(h("div", { class: "cell emptycell" }));
    }
  }

  // a control that doesn't apply to the current copy: dimmed in place (the
  // plugins' THRESH/WAVE pattern), or the hard-wired destination as text
  function offCell(c) {
    const opt = opts.find((o) => o.label === current);
    const fixed = c.fixed && opt ? fill(c.fixed, opt.vars) : "";
    if (fixed) return h("div", { class: "cell fixedcell", title: `${opt.label} envelope is wired to ${fixed}` },
      h("div", { class: "fixed" }, "→ " + fixed), h("span", { class: "clabel" }, c.label));
    const mark = c.as === "toggle" ? h("span", { class: "dot" })
      : h("span", { class: "ghostknob" });
    return h("div", { class: `cell off ${c.as === "toggle" ? "dotcell" : "kcell"}` }, mark, h("span", { class: "clabel" }, c.label));
  }

  function selectCell() {
    const labels = [...opts.map((o) => o.label), ...(g.select.all ? [g.select.all] : [])];
    const btns = labels.map((l) => h("button", { class: l === current ? "on" : "", onclick: () => {
      lsSet(selKey, l);
      if (shared) for (const fn of sharedSelects.get(shared) || []) fn(l);
      else { current = l; build(); }
    } }, l));
    return h("div", { class: "cell segcell selcell" }, h("div", { class: "seg" }, btns), h("span", { class: "clabel" }, g.select.label));
  }

  function control(c, ps) {
    const p = ps[0];
    const write = (v) => { begin(); for (const q of ps) setValue(q, v); };
    const reset = () => { if (saved[p.key] != null) { begin(); for (const q of ps) setValue(q, saved[q.key]); end(); } };
    const as = c.as || (p.options?.length === 2 ? "toggle" : "knob");
    const hover = () => showLast(p, values[p.key]);

    if (as === "toggle") {
      const dot = h("button", { class: "dot", "aria-label": p.name, onclick: () => { begin(); write(values[p.key] === p.max ? p.min : p.max); end(); }, onpointerenter: hover });
      const cell = h("div", { class: "cell dotcell", title: p.name }, dot, h("span", { class: "clabel" }, c.label));
      return bindAll(ps, { update: (v) => dot.classList.toggle("on", v === p.max), changed: (on) => cell.classList.toggle("changed", on), flash: () => flash(cell) }, cell);
    }
    if (as === "tap") { // momentary: sends its one value, holds no state (Black Fountain tap = CC 27 value 0)
      const b = h("button", { class: "btn", title: p.name, onclick: () => driver.sendParam(p, p.min) }, c.label);
      return h("div", { class: "cell btncell" }, b, h("span", { class: "clabel" }, ""));
    }
    if (as === "seg") {
      // c.values: the raw value behind each label, when some values aren't offered (JV-2080: no PCM card group)
      const labels = c.labels || p.options, vals = c.values || labels.map((_, i) => p.min + i);
      const btns = labels.map((l, i) => h("button", { title: p.options?.[vals[i] - p.min], onclick: () => { begin(); write(vals[i]); end(); }, onpointerenter: hover }, l));
      const cell = h("div", { class: "cell segcell" }, h("div", { class: "seg" }, btns), h("span", { class: "clabel" }, c.label));
      return bindAll(ps, { update: (v) => btns.forEach((b, i) => b.classList.toggle("on", vals[i] === v)), changed: (on) => cell.classList.toggle("changed", on), flash: () => flash(cell) }, cell);
    }
    if (as === "pick") {
      const optionList = () => Array.from({ length: p.options ? p.options.length : p.max - p.min + 1 }, (_, i) => fmt(p, p.min + i)).map((o, i) => new Option(o, p.min + i))
        .filter((o) => !c.values || c.values.includes(Number(o.value)));
      const sel = h("select", { class: "box", onchange: (e) => { begin(); write(Number(e.target.value)); end(); }, onpointerenter: hover }, optionList());
      const cell = h("label", { class: "cell pickcell", title: p.name }, sel, h("span", { class: "clabel" }, c.label));
      // wave names change with the tone's wave group / bank — rebuild the list when they do
      if (p.waveLookup) for (const k of [p.waveLookup.groupKey, p.waveLookup.groupIdKey])
        unbind.push(register(k, { update: () => { sel.replaceChildren(...optionList()); sel.value = values[p.key]; } }));
      return bindAll(ps, { update: (v) => { sel.value = v; }, changed: (on) => cell.classList.toggle("changed", on), flash: () => flash(cell) }, cell);
    }
    const k = createKnob({ label: c.label, fmt, onBegin: begin, onChange: write, onEnd: end, onReset: reset, onHover: showLast,
      ...(g.part ? { size: 30, showValue: true } : {}) });
    k.setParam(p);
    return bindAll(ps, { update: k.set, changed: k.setChanged, flash: k.flash }, k.el);
  }

  // a part's patch: bank + patch pickers over the part's patch group, group ID and number
  // (the driver sends the three together). Names come from the unit's patch page.
  function patchCell(c, ps) {
    const [gp, ip, np] = ps.length === 2 ? [ps[0], null, ps[1]] : ps;
    const bankSel = h("select", { class: "box pbank", title: "bank" });
    const progSel = h("select", { class: "box pprog", title: "patch" });
    const cell = h("div", { class: "cell patchcell" }, h("div", { class: "patchpick" }, bankSel, progSel), h("span", { class: "clabel" }, c.label));
    let shown = null;
    const draw = () => {
      const { list, b } = partPatch(g.part), bi = b ? list.indexOf(b) : -1;
      const key = `${bi}|${values[gp.key]}|${ip ? values[ip.key] : ""}`;
      if (key !== shown) { // the lists only change with the bank
        shown = key;
        const other = `${String(gp.options?.[values[gp.key] - gp.min] ?? "?").toLowerCase()}${ip ? ` ${values[ip.key]}` : ""}`;
        bankSel.replaceChildren(...list.map((x, i) => new Option(x.label, i)), ...(bi < 0 ? [new Option(other, -1)] : []));
        const count = b?.count ?? np.max + 1;
        progSel.replaceChildren(...Array.from({ length: count }, (_, k) => new Option(`${String(k + 1).padStart(3, "0")}  ${bankName2(b, k) ?? ""}`.trimEnd(), k)));
      }
      bankSel.value = String(bi); progSel.value = String(values[np.key]);
    };
    bankSel.onchange = () => {
      const { list } = partPatch(g.part), b = list[Number(bankSel.value)];
      if (!b) return;
      begin(); setValue(gp, b.group); if (ip) setValue(ip, b.id); setValue(np, Math.min(values[np.key] ?? 0, b.count - 1)); end();
    };
    progSel.onchange = () => { begin(); setValue(np, Number(progSel.value)); end(); };
    const changed = () => cell.classList.toggle("changed", ps.some((p) => saved[p.key] != null && saved[p.key] !== values[p.key]));
    for (const p of ps) unbind.push(register(p.key, { update: draw, changed, flash: () => flash(cell) }));
    draw(); changed();
    return cell;
  }

  // register each shown param (display follows the first); update now
  function bindAll(ps, ctl, el) {
    ps.forEach((q, i) => unbind.push(register(q.key, i === 0 ? ctl : { update() {}, flash: ctl.flash })));
    ctl.update(values[ps[0].key]);
    ctl.changed?.(saved[ps[0].key] != null && saved[ps[0].key] !== values[ps[0].key]);
    return el;
  }

  // envelope shape drawn from DADSR — the knobs beside it are the handles
  function envCell(c, ps) {
    const W = 150, H = 46;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`); svg.setAttribute("class", "envgraph");
    const base = document.createElementNS(svg.namespaceURI, "line");
    Object.entries({ x1: 0, x2: W, y1: H - 2, y2: H - 2, class: "base" }).forEach(([k, v]) => base.setAttribute(k, v));
    const path = document.createElementNS(svg.namespaceURI, "path");
    svg.append(base, path);
    const draw = () => {
      const [d, a, dc, s, r] = ps.map((p) => (values[p.key] - p.min) / (p.max - p.min || 1));
      const seg = (W - 8) / 4.4, y0 = H - 2, top = 3, sy = y0 - s * (y0 - top);
      let x = 1;
      const pts = [[x, y0]];
      x += d * seg; pts.push([x, y0]);
      x += a * seg + 1; pts.push([x, top]);
      x += dc * seg + 1; pts.push([x, sy]);
      x += seg * 0.4; pts.push([x, sy]);
      x += r * seg + 1; pts.push([x, y0]);
      path.setAttribute("d", "M" + pts.map((q) => q.map((n) => n.toFixed(1)).join(",")).join(" L"));
    };
    ps.forEach((p) => unbind.push(register(p.key, { update: draw })));
    draw();
    return h("div", { class: "cell widecell" }, svg, h("span", { class: "clabel" }, c.label));
  }

  // 16 steps as bars; drag across to draw, alt-click = rest (track 1) / reset (2–4)
  function stepsCell(c, ps) {
    const grid = h("div", { class: "steps" });
    for (const p of ps) {
      const bar = h("i");
      const step = h("div", { class: "step" }, bar);
      const update = (v) => {
        step.classList.toggle("rest", v >= 126);
        bar.style.height = v >= 126 ? "0%" : (v / 125) * 100 + "%";
        step.dataset.mark = v === 127 ? "rest" : v === 126 ? "rst" : "";
      };
      unbind.push(register(p.key, { update, flash: () => flash(step) }));
      update(values[p.key]);
      grid.append(step);
    }
    const at = (e) => {
      const r = grid.getBoundingClientRect();
      const i = Math.max(0, Math.min(ps.length - 1, Math.floor(((e.clientX - r.left) / r.width) * ps.length)));
      const v = Math.round(Math.max(0, Math.min(1, 1 - (e.clientY - r.top) / r.height)) * 125);
      return { p: ps[i], v };
    };
    grid.addEventListener("pointerdown", (e) => {
      e.preventDefault(); grid.setPointerCapture(e.pointerId); begin();
      const first = at(e);
      if (e.altKey) { setValue(first.p, first.p.max); end(); return; }
      setValue(first.p, first.v);
      const move = (ev) => { const { p, v } = at(ev); setValue(p, v); };
      const up = () => { grid.removeEventListener("pointermove", move); grid.removeEventListener("pointerup", up); end(); };
      grid.addEventListener("pointermove", move); grid.addEventListener("pointerup", up);
    });
    return h("div", { class: "cell widecell stepscell" }, grid, h("span", { class: "clabel" }, c.label));
  }

  if (shared) (sharedSelects.get(shared) || sharedSelects.set(shared, new Set()).get(shared)).add((l) => { current = l; build(); });
  build();
  return el;
}

function flash(el) { el.classList.remove("rx"); void el.offsetWidth; el.classList.add("rx"); }

// ---------- hardware ----------
async function getFromSynth() {
  try {
    status("asking the synth for its edit buffer…");
    const { values: v, at } = await driver.requestPatch();
    if (at) setCurrent(at.bank, at.prog); // units that report which slot is playing (PRO-800)
    const before = snapshot();
    saved = { ...v };
    applyAll(v, { send: false });
    commitUndo(before);
    status(`read edit buffer${nameParams().length ? ` — “${nameString()}”` : ""}`);
  } catch (e) { status(e.message + " — check both MIDI cables, the channel, and sysex on the synth", true); }
}

// test notes go to the editor channel, unless the schema names a param holding a part's receive
// channel (U-110: ch 16 is control-only, part 1 listens on its own RCV CH)
const noteChannel = () => { const k = schema.noteChannelParam?.replace("{part}", selPart); return k && values[k] != null && values[k] < 16 ? values[k] : channel(); };
// polyphonic: one entry per source (a computer key, or "hold" for space / the hold button), each
// remembering the channel + note it started with so an octave or channel change mid-hold still
// releases the right note
const held = new Map();
const sounding = (ch, n) => [...held.values()].some((h) => h.ch === ch && h.n === n);
function noteOn(id, n, vel = 100) {
  if (held.has(id)) return;
  if (id !== "strip" && inKeys(n)) selectKey(n); // drums: playing a key picks it
  const ch = noteChannel();
  held.set(id, { ch, n });
  midi.noteOn(ch, n, vel);
  $("#hold").classList.add("on");
}
function noteOff(id) {
  const h = held.get(id);
  if (!h) return;
  held.delete(id);
  if (!sounding(h.ch, h.n)) midi.noteOff(h.ch, h.n); // the same note held by another key keeps ringing
  $("#hold").classList.toggle("on", held.size > 0);
}
function allNotesOff() { for (const id of [...held.keys()]) noteOff(id); }
const toggleHold = () => held.size ? allNotesOff() : noteOn("hold", 12 * octave + 12);

// a MIDI keyboard (setup → keyboard in) plays whichever synth is open: notes join the held set
// (so they release on disconnect / blur like the computer keys); bend, pressure, mod wheel and
// sustain pass through on the note channel. Its other CCs stay off the synth — edit wouldn't
// know a param had moved.
function keyboardIn(data) {
  if (pad.active) return pad.handle(data, view === "edit" && !!schema);
  if (view !== "edit" || !schema) return;
  const kind = data[0] & 0xf0;
  if (kind === 0x90 && data[2] > 0) return noteOn(`in:${data[1]}`, data[1], data[2]);
  if (kind === 0x90 || kind === 0x80) return noteOff(`in:${data[1]}`);
  const out = [kind | noteChannel(), ...data.slice(1)];
  if (kind === 0xa0 || kind === 0xd0 || kind === 0xe0) return midi.sendLatest(out);
  if (kind === 0xb0 && (data[1] === 1 || data[1] === 64)) midi.sendLive(out);
}
function fillKeyboard() {
  if (!midi.access) return;
  const want = midi.savedKeyboard(), ins = midi.inputs();
  $("#kbd").replaceChildren(h("option", { value: "" }, "—"), ...ins.map((p) => h("option", { value: p.id }, p.name)));
  $("#kbd").value = ins.some((p) => p.id === want) ? want : "";
  syncPad();
}

// a Launchpad X as keyboard in plays Sequence's tilted octave-row layout (launchpad.js)
const pad = new LaunchpadKeys(midi, {
  play: (id, n, vel) => noteOn(id, n, vel),
  stop: (id) => noteOff(id),
  panic: allNotesOff,
  get: lsGet, set: lsSet,
});
function syncPad() {
  pad.sync();
  $("#padkey").hidden = !pad.active;
  $("#padroot").value = String(pad.root);
  $("#padscale").value = pad.scale;
}

// ---------- setup ----------
function fillPorts() {
  if (!midi.access) return;
  const want = midi.savedPorts(portId(schema.id));
  const fillSel = (sel, ports, id) => {
    sel.replaceChildren(h("option", { value: "" }, "—"), ...ports.map((p) => h("option", { value: p.id }, p.name)));
    sel.value = ports.some((p) => p.id === id) ? id : "";
  };
  fillSel($("#in"), midi.inputs(), want.in);
  fillSel($("#out"), midi.outputs(), want.out);
  usePorts();
  if (!midi.inputs().length && !midi.outputs().length) status("no MIDI ports — is the interface plugged in?", true);
}

async function selectDevice(id) {
  schema = await (await fetch(`devices/${id}.json`)).json();
  const lr = await fetch(`devices/${id}.layout.json`);
  byKey = new Map(schema.params.map((p) => [p.key, p]));
  layout = lr.ok ? await lr.json() : autoLayout();
  lsSet("device", id);
  midi.gapMs = schema.gapMs ?? 2;
  if (APP) await pullLibrary(schema.id);
  driver = makeDriver(schema, midi, channel, { get: (k) => lsGet(`${schema.id}.${k}`, null), set: (k, v) => { lsSet(`${schema.id}.${k}`, v); if (APP && k === "library") pushLibrary(schema.id, v); } });
  // until GET reads the synth: bipolar params sit at centre, the rest at min
  values = Object.fromEntries(schema.params.map((p) => [p.key, p.default ?? (p.display === "bipolar" ? clamp(p, -(p.valueOffset || 0)) : p.min)]));
  // takeover units (Hedra): edit's last sound comes back, and connecting pushes it
  if (schema.takeover) try { Object.assign(values, JSON.parse(lsGet(`${schema.id}.live`, "{}"))); } catch {}
  saved = {}; undo = []; redo = [];
  selPart = Math.max(1, Math.min(schema.partCount || 1, Number(lsGet(`${schema.id}.part`, "1")) || 1));
  renderModes();
  $("#ch").value = channel() + 1;
  $("#pname").closest(".cell").hidden = !nameParams().length; // D-110 rhythm setup: no name
  $("#hold").closest(".cell").hidden = !!schema.noNotes; // effects pedals: no test note
  document.body.classList.toggle("noread", driver.canRead === false);
  document.body.classList.toggle("canwrite", !!driver.writeProgram);
  $("#pname").maxLength = nameParams().length || 16;
  $("#synthname").textContent = schema.name;
  const helps = schema.params.some((p) => p.note || p.panel);
  $("#help").hidden = !helps;
  $("#help").textContent = helps ? "hover a control: what it does" + (schema.params.some((p) => p.panel) ? " and where it lives on the unit" : "") : "";
  fillPorts();
  renderProgramControls();
  renderFaceplate();
  renderName();
  refreshBackups();
  $("#backup .plabel").textContent = driver.captureBank ? "capture bank" : "create backup";
  $("#setup-steps").replaceChildren(...(schema.setup || []).map((s) => h("li", {}, s)));
}

async function boot() {
  let midiErr = null;
  try { await midi.init(); } catch (e) { midiErr = e; }
  midi.onPorts = () => { fillKeyboard(); if (schema) fillPorts(); };
  midi.onKeyboard = keyboardIn;
  fillKeyboard();
  midi.on((ev) => {
    if (!driver) return;
    $("#rx").classList.remove("blink"); void $("#rx").offsetWidth; $("#rx").classList.add("blink");
    // synth changed program on its front panel → pull the new sound in
    if (driver.isEcho?.(ev)) return; // our own message bounced back by the synth's soft thru
    // units with their own program-change channel (Texture Lab PC.CH, 16 at every power-on)
    const progCh = schema.programs?.channel ? schema.programs.channel - 1 : channel();
    if ((ev.type === "program" ? ev.ch === progCh : ev.ch === channel()) && banks().length && followProgram(ev)) return;
    for (const { param, value } of driver.decode(ev)) {
      if (performance.now() - (touched.get(param.key) ?? -Infinity) < ECHO_MS) continue; // edit is moving it
      setValue(param, value, { send: false, from: "synth" });
    }
  });

  // skip files that don't parse yet (a device being written right now).
  // no api → the static site build: its devices.json stands in
  try { const r = await fetch("api/devices"); if (r.ok && r.headers.get("content-type")?.includes("json")) { devices = await r.json(); LOCAL = true; } } catch {}
  if (!LOCAL) devices = await (await fetch("devices.json")).json();
  devices = devices.filter((d) => !d.error);
  $("#in").onchange = $("#out").onchange = usePorts;
  $("#kbd").onchange = () => { midi.useKeyboard($("#kbd").value); syncPad(); };
  $("#padroot").replaceChildren(...NOTE_NAMES.map((n, i) => h("option", { value: String(i) }, n)));
  $("#padscale").replaceChildren(...Object.keys(SCALES).map((k) => h("option", { value: k }, k.replace("-", " "))));
  $("#padroot").onchange = $("#padscale").onchange = () => pad.setKey(Number($("#padroot").value), $("#padscale").value);
  addEventListener("pagehide", () => pad.release());
  $("#back").onclick = disconnect;
  shelfDrop();
  // the empty cells after the last card count too: dragging there moves it to the end
  $("#rackcards").addEventListener("dragover", (e) => {
    if (!dragging || e.target !== e.currentTarget) return;
    e.preventDefault();
    if (e.currentTarget.lastElementChild !== dragging) e.currentTarget.append(dragging);
  });
  $("#recheck").onclick = () => renderRack({ force: true });
  $("#connect-go").onclick = () => runConnect();
  $("#connect-retry").onclick = () => runConnect();
  $("#connect-skip").onclick = () => { skipNames = true; };
  if (APP) {
    $("#updates").hidden = false;
    appVersion().then((v) => { $("#updinfo").textContent = `edit ${v}`; }).catch(() => {});
    $("#checkupd").onclick = async () => {
      $("#checkupd").disabled = true;
      $("#updinfo").textContent = "checking…";
      try { $("#updinfo").textContent = await invoke("check_update"); }
      catch (e) { $("#updinfo").textContent = `check failed: ${String(e).slice(0, 120)}`; }
      $("#checkupd").disabled = false;
    };
  }
  $("#reconnect").onclick = () => { closeSetup(); startConnect(schema.id, { auto: false }); };
  $("#ch").onchange = (e) => { lsSet(`${schema.id}.ch`, e.target.value); telemetry(); };
  const mk = createKnob({ label: "amount", fmt: (p, v) => v + "%", onBegin() {}, onEnd() {},
    onChange: (v) => { mutAmt = v; lsSet("mutate", v); }, onHover: (p, v) => showLast(p, v) });
  mk.setParam({ key: "mutate", name: "Mutate Amount", min: 2, max: 60 });
  mk.set(mutAmt);
  $("#mutknob").replaceWith(mk.el);
  barcode();
  $("#get").onclick = getFromSynth;
  $("#send").onclick = () => { driver.sendPatch(values); setStale(false); status("sent whole patch to edit buffer"); };
  $("#hold").onclick = toggleHold;
  $("#undo").onclick = doUndo;
  $("#redo").onclick = doRedo;
  $("#ab").onclick = toggleCompare;
  $("#mutate").onclick = () => randomize(schema.params, mutateAmount());
  $("#random").onclick = () => randomize(schema.params);
  $("#prev").onclick = () => stepProgram(-1);
  $("#next").onclick = () => stepProgram(1);
  $("#progpick").onchange = (e) => {
    const v = Number(e.target.value);
    if (v < 0) { e.target.value = cur.prog; return readBankNames(cur.bank); }
    goProgram(cur.bank, v);
  };
  $("#setup-close").onclick = closeSetup;
  $("#setup").onclick = (e) => { if (e.target === $("#setup")) closeSetup(); };
  $("#backup").onclick = createBackup;
  $("#store").onclick = openStore;
  $("#st-cancel").onclick = () => $("#storedlg").close();
  $("#st-go").onclick = doStore;
  $("#sq-cancel").onclick = () => $("#seqdlg").close();
  $("#sq-go").onclick = saveInstrument;
  $("#sq-name").oninput = describeInstrument;
  if (APP) { $("#seqcell").hidden = false; $("#toseq").onclick = openInstrument; }
  $("#st-prog").onchange = () => { stTarget.prog = Math.max(0, Math.min(banks()[stTarget.bank].count - 1, Number($("#st-prog").value) - progBase())); readTarget(); };
  $("#libtoggle").onclick = openSetup;
  $("#pname").oninput = (e) => setName(e.target.value);


  await renderRack();
  status(midiErr ? "Web MIDI unavailable (" + midiErr.message + ") — use Chrome and allow MIDI + SysEx" : "pick a synth", !!midiErr);
}

// ---------- programs on the synth ----------
// schema.programs.banks: [{ label, msb?, lsb?, count, dump?, write? }] — dump =
// readable over sysex (backups, names, store's read-first), write = storable
// slot numbers as the unit shows them: 001-128 by default, 00-99 where it counts from zero (PRO-800)
const progBase = () => (schema?.programs?.zeroBased ? 0 : 1);
// perBank: one flat run of program numbers the unit shows as bank·slot (Texture Lab: 8 × 16 → 2·05)
const pad3 = (n) => { const per = schema?.programs?.perBank;
  if (per) return `${Math.floor(n / per) + 1}·${String((n % per) + 1).padStart(per >= 10 ? 2 : 1, "0")}`; // D-110: 8 × 8 → 1·5 (I-15)
  return schema?.programs?.zeroBased ? String(n).padStart(2, "0") : String(n + 1).padStart(3, "0"); };
const slotKey = (b, p) => `${b}-${p}`;
const banks = () => schema.programs?.banks || [];
// banks you can play/step through (patch/timbre memories on the D-110 are backup-only)
const navBanks = () => banks().map((b, bi) => ({ ...b, bi })).filter((b) => !b.backupOnly && lsGet(`${schema.id}.absent.${b.bi}`, "") !== "1");
const bankName = (bi) => { const l = banks()[bi]?.label ?? String(bi + 1); return /^\d+$/.test(l) ? `bank ${l}` : l; };
const slotName = (bi, p) => `${bankName(bi)} · ${pad3(p)}`;
function names() { try { return JSON.parse(lsGet(`${schema.id}.names`, "{}")); } catch { return {}; } }

// when each bank's names were last read from the synth; older than this → re-read on connect
const NAMES_STALE_MS = 72 * 3600 * 1000;
const namesStamp = (bi) => { lsSet(`${schema.id}.namesAt.${bi}`, String(Date.now())); };
function namesAge(bi) {
  let at = Number(lsGet(`${schema.id}.namesAt.${bi}`, "0"));
  // names saved before timestamps existed: count them as fresh from now
  if (!at) { const b = banks()[bi], known = names();
    if (b && Array.from({ length: b.count }, (_, p) => known[slotKey(bi, p)]).some(Boolean)) { namesStamp(bi); at = Date.now(); } }
  return at ? Date.now() - at : Infinity;
}
function ageText(ms) {
  if (!isFinite(ms)) return "not read yet";
  const m = ms / 60000;
  return m < 2 ? "just read" : m < 90 ? `${Math.round(m)} min old` : m < 48 * 60 ? `${Math.round(m / 60)} h old` : `${Math.round(m / 1440)} d old`;
}

function renderProgramControls() {
  const bs = navBanks();
  $("#progcell").hidden = !bs.length;
  $("#storecell").hidden = !bs.some((b) => b.write) || !driver.writeProgram;
  if (!bs.length) return;
  try { cur = JSON.parse(lsGet(`${schema.id}.prog`, "")) || cur; } catch { cur = { bank: 0, prog: 0 }; }
  if (!bs.some((b) => b.bi === cur.bank)) cur = { bank: bs[0].bi, prog: 0 };
  // a few banks → buttons (Mopho 1/2/3); many → a dropdown (JV user/presets/cards/exp)
  // short names (Mopho 1/2/3) → buttons; long or many (JV, TG-55) → a dropdown
  $("#banks").replaceChildren(bs.length <= 3 && bs.every((b) => b.label.length <= 3)
    ? h("div", { class: "seg" }, bs.map((b) => h("button", { "data-b": b.bi, onclick: () => goProgram(b.bi, cur.prog) }, b.label)))
    : h("select", { class: "box bankpick", onchange: (e) => goProgram(Number(e.target.value), cur.prog) }, bs.map((b) => new Option(b.label, b.bi))));
  showCurrent();
}

function setCurrent(bank, prog) {
  cur = { bank, prog };
  lsSet(`${schema.id}.prog`, JSON.stringify(cur));
  showCurrent();
}

function showCurrent() {
  document.querySelectorAll("#banks button").forEach((b) => b.classList.toggle("on", Number(b.dataset.b) === cur.bank));
  const pick = $("#banks select"); if (pick) pick.value = cur.bank;
  renderProgPick();
}

// the program dropdown: every slot in the current bank, by name where known
let pickBank = null;
function renderProgPick() {
  const sel = $("#progpick"), b = banks()[cur.bank]; if (!sel || !b) return;
  const known = names();
  const label = (p) => `${pad3(p)} ${known[slotKey(cur.bank, p)] ?? "—"}`;
  if (pickBank !== cur.bank || sel.options.length !== b.count + 1) {
    sel.replaceChildren(...Array.from({ length: b.count }, (_, p) => new Option(label(p), p)),
      new Option(scanningNames ? "reading names…" : `↻ read names (${ageText(namesAge(cur.bank))})`, -1));
    pickBank = cur.bank;
  } else for (let p = 0; p < b.count; p++) sel.options[p].textContent = label(p);
  sel.value = cur.prog;
  sel.title = known[slotKey(cur.bank, cur.prog)] || "programs in this bank";
}

// names for one bank. Readable banks come straight from memory (no sound
// change; Roland reads just the name bytes); ROM banks are stepped through —
// select each slot, read the edit buffer's name — and never change, so that
// scan runs once and is kept. A bank whose every slot reads the same name
// isn't really there (JV expansion slot with no board) and gets hidden.
let scanningNames = false, skipNames = false;
async function readNames(bi, onEach = () => {}) {
  const b = banks()[bi], known = names(), direct = b.dump;
  if (!b.dump && b.bankDump && driver.requestBank) { // U-110: all 64 in one read
    if (!scanningNames || skipNames) return false;
    const slots = await driver.requestBank(bi);
    slots.forEach((sl, p) => { known[slotKey(bi, p)] = sl.name || "(unnamed)"; });
    lsSet(`${schema.id}.names`, JSON.stringify(known)); namesStamp(bi); onEach(b.count);
    return true;
  }
  const got = [];
  for (let p = 0; p < b.count; p++) {
    if (!scanningNames || skipNames) return false;
    let name;
    if (direct) {
      if (driver.requestSlotName) name = await driver.requestSlotName(bi, p);
      else { const r = await driver.requestProgram(bi, p); name = r.name ?? nameParams().map((q) => String.fromCharCode(r.values[q.key] ?? 32)).join("").trim(); }
    } else {
      await driver.programChange(bi, p);
      await new Promise((r) => setTimeout(r, midi.drainMs() + 120));
      if (driver.requestName) name = await driver.requestName();
      else { const { values: v } = await driver.requestPatch(); name = nameParams().map((q) => String.fromCharCode(v[q.key] ?? 32)).join("").trim(); }
    }
    got.push(name);
    known[slotKey(bi, p)] = name || "(unnamed)";
    if (p % 8 === 7) lsSet(`${schema.id}.names`, JSON.stringify(known));
    onEach(p + 1);
  }
  lsSet(`${schema.id}.names`, JSON.stringify(known));
  namesStamp(bi);
  if (!direct) {
    lsSet(`${schema.id}.romScanned.${bi}`, "1");
    if (b.count > 8 && got[0] && got.every((x) => x === got[0])) lsSet(`${schema.id}.absent.${bi}`, "1");
  }
  return true;
}

// the "↻ read names" entry in the program dropdown: just this bank
async function readBankNames(bi) {
  if (scanningNames) { scanningNames = false; return; }
  const b = banks()[bi]; if (!b) return;
  if (!b.dump && JSON.stringify(saved) !== JSON.stringify(values) &&
      !confirm(`Reading ${b.label} names steps the synth through every slot — your unsaved edit will be replaced. Carry on?`)) return;
  const back = { ...cur };
  scanningNames = true; skipNames = false; pickBank = null; renderProgPick();
  try { await readNames(bi, (n) => { if (n % 8 === 0) status(`reading ${b.label} names… ${n}/${b.count}`); }); }
  catch (e) { status(`stopped reading names: ${e.message}`, true); }
  scanningNames = false; pickBank = null;
  if (!b.dump) goProgram(back.bank, back.prog);
  renderProgPick();
  status(`read ${b.label} names`);
}

// ---------- rack → connect → edit ----------
let devices = [], view = "rack";
// line drawing of each unit (devices/<id>.svg), inlined so it takes the page colour
const artCache = new Map();
async function art(id) {
  if (!artCache.has(id)) artCache.set(id, fetch(`devices/${id}.svg`).then((r) => (r.ok ? r.text() : "")).catch(() => ""));
  const el = h("div", { class: "art" }); el.innerHTML = await artCache.get(id);
  const svg = el.querySelector("svg"); if (svg) { const hi = svg.cloneNode(true); hi.classList.add("hi"); el.append(hi); } // for the checking sweep
  return el;
}
function setView(v) {
  view = v; document.body.className = `state-${v}`;
  // device flags survive view changes: noread = nothing can be asked, canwrite = store still works (OBNE)
  document.body.classList.toggle("noread", driver?.canRead === false);
  document.body.classList.toggle("canwrite", !!driver?.writeProgram);
}

function rackOrder() {
  let order = []; try { order = JSON.parse(lsGet("rackOrder", "[]")); } catch {}
  const pos = (id) => { const i = order.indexOf(id); return i < 0 ? 1e3 + devices.findIndex((d) => d.id === id) : i; };
  return [...devices].sort((a, b) => pos(a.id) - pos(b.id));
}

// the shelf: units not in use right now (sold, lent, in the other room). No card and
// no checking — drag a card down onto it, or its name back up into the rack
function shelf() { try { return JSON.parse(lsGet("rackShelf", "[]")); } catch { return []; } }
const setShelf = (ids) => lsSet("rackShelf", JSON.stringify([...new Set(ids)]));
const saveOrder = () => lsSet("rackOrder", JSON.stringify([...$("#rackcards").children].map((c) => c.dataset.id)));

async function renderRack({ force = false } = {}) {
  setView("rack");
  $("#synthname").textContent = "";
  const shelved = shelf();
  renderShelf(shelved);
  const cards = await Promise.all(rackOrder().filter((d) => !shelved.includes(d.id) && !d.modeOf).map(async (d) => {
    const ports = midi.access ? midi.savedPorts(d.id) : {};
    const outName = midi.access && midi.access.outputs.get(ports.out)?.name;
    const inName = midi.access && midi.access.inputs.get(ports.in)?.name;
    let last = "no backup yet";
    try {
      const { backups } = await listBackups(d.id);
      if (backups[0]) last = "backed up " + new Date(backups[0].at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    } catch {}
    const supported = TRANSPORTS.includes(d.transport);
    const cabled = outName && (inName || OUT_ONLY.includes(d.transport)); // pedals that can't be read need MIDI out only
    const state = h("div", { class: "rstate" }, !supported ? "driver coming" : cabled ? h("span", { class: "dots" }, "checking") : "ports not set");
    const go = h("button", { class: "btn", onclick: (e) => { e.stopPropagation(); startConnect(lastMode(d.id)); } }, "connect");
    const card = h("fieldset", { class: `grp rackcard${!supported ? " pending" : cabled ? " waiting" : ""}`, draggable: "true", "data-id": d.id, onclick: () => (card.classList.contains("online") || card.classList.contains("untested")) && startConnect(lastMode(d.id)) },
      h("legend", {}, h("span", { class: "rdot" }), d.name),
      await art(d.id),
      h("div", { class: "rinfo" }, state,
        outName ? `${outName} · ch ${lsGet(`${d.id}.ch`, "") || "—"}` : `ch ${lsGet(`${d.id}.ch`, "") || "—"}`, h("br"), last),
      h("div", { class: "rgo" }, go));
    return { d, card, state, ready: supported && !!cabled, ports, supported };
  }));
  $("#rackcards").replaceChildren(...cards.map((c) => c.card));
  cards.forEach((c) => dragCard(c.card));
  probeRack(cards, { force });
}

// drag a card onto another to reorder (the order is kept), or onto the shelf
let dragging = null;
function dragStart(el, e) {
  dragging = el; el.classList.add("dragging"); document.body.classList.add("dragcard");
  e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", el.dataset.id);
}
function dragDone(el) { el.classList.remove("dragging"); dragging = null; document.body.classList.remove("dragcard"); $("#shelf").classList.remove("over"); }
function dragCard(card) {
  card.addEventListener("dragstart", (e) => dragStart(card, e));
  card.addEventListener("dragend", () => {
    dragDone(card);
    saveOrder();
    if (shelf().includes(card.dataset.id)) renderRack();
  });
  card.addEventListener("dragover", (e) => {
    if (!dragging || dragging === card) return;
    e.preventDefault();
    const r = card.getBoundingClientRect();
    const after = e.clientX > r.left + r.width / 2;
    card.parentNode.insertBefore(dragging, after ? card.nextSibling : card);
  });
}

function renderShelf(ids) {
  const list = ids.map((id) => devices.find((d) => d.id === id)).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name));
  $("#shelf").classList.toggle("empty", !list.length);
  $("#shelfcount").textContent = list.length ? `· ${list.length}` : "";
  $("#shelfitems").replaceChildren(...list.map((d) => {
    const chip = h("button", { class: "shelfchip", draggable: "true", "data-id": d.id, title: "drag up into the rack to use it again" }, d.name);
    chip.addEventListener("dragstart", (e) => dragStart(chip, e));
    chip.addEventListener("dragend", () => {
      dragDone(chip);
      // let go among the cards: it's back in the rack, where it was dropped
      if (chip.parentNode === $("#rackcards")) { setShelf(shelf().filter((x) => x !== d.id)); saveOrder(); renderRack(); }
      else renderShelf(shelf());
    });
    return chip;
  }));
}
function shelfDrop() {
  const el = $("#shelf");
  el.addEventListener("dragover", (e) => {
    if (!dragging) return;
    e.preventDefault(); el.classList.add("over");
    if (dragging.classList.contains("shelfchip") && dragging.parentNode !== $("#shelfitems")) $("#shelfitems").append(dragging);
  });
  el.addEventListener("dragleave", (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove("over"); });
  el.addEventListener("drop", (e) => {
    e.preventDefault(); el.classList.remove("over");
    if (dragging?.classList.contains("rackcard")) setShelf([...shelf(), dragging.dataset.id]);
  });
}

// last answer from each synth, so coming back to the rack doesn't re-ask;
// older than this (or ↻ check again) and it asks again
const PROBE_FRESH_MS = 15 * 60 * 1000;
function probeCache() { try { return JSON.parse(lsGet("probe", "{}")); } catch { return {}; } }
function rememberProbe(id, ok) { const c = probeCache(); c[id] = { ok: !!ok, at: Date.now() }; lsSet("probe", JSON.stringify(c)); }

function showProbe(c, ok) {
  c.card.classList.remove("waiting", "probing");
  c.card.classList.toggle("online", !!ok); c.card.classList.toggle("offline", !ok);
  c.state.hidden = true; // the dot says it; "ports not set" stays when there's nothing to try
}

// ask each synth on its saved ports whether it's there — one at a time, so
// synths sharing a port (JV / D-110 / TG-55 on 8) don't talk over each other
let probing = 0;
async function probeRack(cards, { force = false } = {}) {
  const run = ++probing;
  const cache = probeCache();
  cards = cards.filter((c) => c.supported);
  const fresh = (c) => !force && cache[c.d.id] && Date.now() - cache[c.d.id].at < PROBE_FRESH_MS && cache[c.d.id].ok !== "untested";
  for (const c of cards) if (c.ready && fresh(c)) showProbe(c, cache[c.d.id].ok);
  const all = cards;
  const summary = rackSummary = () => { const n = all.filter((c) => c.card.matches(".online, .marked")).length;
    status(`${n} of ${all.length} connected${n ? " — click one to open it" : ""}`); };
  cards = cards.filter((c) => !c.ready || !fresh(c));
  const toCheck = cards.filter((c) => c.ready).length;
  if (!toCheck) { cards.forEach((c) => !c.ready && c.card.classList.add("offline")); return summary(); }
  if (toCheck) status("checking which synths are connected…");
  let online = 0;
  for (const c of cards) {
    if (run !== probing || view !== "rack") return;
    if (!c.ready) { c.card.classList.add("offline"); continue; }
    c.card.classList.add("probing");
    let ok = false;
    try {
      const sch = await (await fetch(`devices/${c.d.id}.json`)).json();
      midi.gapMs = sch.gapMs ?? 2;
      midi.usePorts(c.d.id, c.ports.in, c.ports.out);
      const ch = () => Number(lsGet(`${c.d.id}.ch`, String(sch.defaultChannel ?? 1))) - 1;
      const drv = makeDriver(sch, midi, ch, { get: (k) => lsGet(`${c.d.id}.${k}`, null), set: (k, v) => lsSet(`${c.d.id}.${k}`, v) });
      if (!drv.probe) {
        c.card.classList.remove("waiting", "probing"); c.card.classList.add("untested"); c.state.hidden = true;
        if (drv.identify && !c.card.querySelector(".ident")) c.card.querySelector(".rgo").append(identButton(c, sch, drv));
        markable(c);
        continue;
      }
      ok = await drv.probe().catch(() => false);
    } catch { ok = false; }
    if (run !== probing) return;
    rememberProbe(c.d.id, ok);
    showProbe(c, ok);
    if (ok) online++;
  }
  if (run === probing) summary();
}

let rackSummary = () => {}; // the rack's "n of m connected" line, set by probeRack

// pedals can't answer, so they can't go green on their own: click the dot to say it's
// connected (kept until clicked off)
function markable(c) {
  const dot = c.card.querySelector(".rdot"), key = `${c.d.id}.here`;
  const show = () => { const on = lsGet(key, "") === "1"; c.card.classList.toggle("marked", on); dot.title = on ? "marked connected — click to unmark" : "click to mark connected"; };
  dot.onclick = (e) => { e.stopPropagation(); lsSet(key, lsGet(key, "") === "1" ? "" : "1"); show(); if (!document.querySelector(".rackcard.waiting")) rackSummary(); };
  show();
}

// pedals can't answer: a button that blinks the pedal's bypass so you can see it's on the line
function identButton(c, sch, drv) {
  const b = h("button", { class: "btn ident", onclick: async (e) => {
    e.stopPropagation();
    if (b.disabled) return;
    b.disabled = true; b.textContent = "blinking…";
    midi.gapMs = sch.gapMs ?? 2;
    midi.usePorts(c.d.id, c.ports.in, c.ports.out);
    await drv.identify().catch(() => {});
    b.disabled = false; b.textContent = "identify";
  } }, "identify");
  b.title = "flicks the pedal's bypass off and on twice (leaves it on)";
  return b;
}

// patch / performance: one button per page of the unit. Switching puts the unit in that
// mode too (its panel-mode param), so what the page edits is what you hear
function renderModes() {
  const fam = family(schema.id);
  $("#modes").hidden = fam.length < 2;
  $("#modes").replaceChildren(...fam.map((d) => h("button", { class: d.id === schema.id ? "on" : "",
    title: d.id === schema.id ? `editing the ${d.modeLabel || d.name}` : d.panelMode == null ? `edit the ${devOf(baseOf(schema.id))?.name ?? schema.name}'s ${d.modeLabel || d.name}`
      : `put the ${schema.name.replace(/ performance$/i, "")} in ${d.modeLabel || d.name} mode and edit that`,
    onclick: () => switchMode(d.id) }, d.modeLabel || d.name)));
}
async function switchMode(id) {
  if (id === schema.id || connecting) return;
  const target = devOf(id), mp = byKey.get(schema.modeParam || "sysPanelMode");
  allNotesOff();
  if (mp && target?.panelMode != null && driver && target.panelMode !== schema.panelMode) {
    driver.sendParam(mp, target.panelMode);
    await new Promise((r) => setTimeout(r, midi.drainMs() + 250)); // the JV reloads its sound
  }
  lsSet(`${baseOf(id)}.mode`, id);
  startConnect(id, { follow: false });
}

// opened from the rack, a page follows the mode the unit is in (JV left in performance → the
// performance page); the mode buttons switch the unit instead
let followMode = true;
async function startConnect(id, { auto = true, follow = true } = {}) {
  followMode = follow;
  probing++; // stop any rack checks in flight
  await selectDevice(id);
  setView("connect");
  $("#connect-title").textContent = `connect · ${schema.name}`;
  $("#connect-art").replaceWith(Object.assign(await art(id), { id: "connect-art" }));
  $("#csteps").replaceChildren(); $("#ctrouble").hidden = true; $("#connect-retry").hidden = true; $("#connect-skip").hidden = true;
  $("#cprogress").classList.add("idle");
  $("#ctrouble-steps").replaceChildren(...(schema.setup || []).map((x) => h("li", {}, x)));
  const ready = $("#out").value && ($("#in").value || driver.canRead === false);
  status(ready ? "connecting…" : "pick the synth's MIDI in + out and its channel, then connect");
  if (ready && auto) runConnect();
}

function step(text) {
  const li = h("li", { class: "run" }, text); $("#csteps").append(li);
  return { ok: (t) => { li.className = "ok"; if (t) li.textContent = t; }, err: (t) => { li.className = "err"; if (t) li.textContent = t; } };
}
function progress(done, total, label) {
  const bar = $("#cprogress"); bar.classList.toggle("idle", !total);
  bar.querySelector(".pfill").style.width = total ? (done / total) * 100 + "%" : "0";
  bar.querySelector(".plabel").textContent = label || "";
}

let connecting = false, modeWarning = "";
async function runConnect() {
  if (connecting) return; connecting = true;
  $("#csteps").replaceChildren(); $("#ctrouble").hidden = true; $("#connect-retry").hidden = true; progress(0, 0);
  try {
    if (!$("#out").value || (!$("#in").value && driver.canRead !== false)) { status("pick both MIDI ports first", true); return; }
    usePorts(); lsSet(`${schema.id}.ch`, $("#ch").value);
    if (driver.canRead === false) {
      step(schema.liveNote || `the ${schema.name} can't be asked anything — live controls, preset select and bank capture`).ok();
      pickBank = null; renderProgramControls(); setView("edit");
      if (schema.takeover) { driver.sendPatch(values); setStale(false); status(`${schema.name} · edit's sound sent — the pedal now matches the controls`); return; }
      setStale(true); // nothing read yet — the knobs are guesses until send / a stored pattern
      status(driver.keepsLibrary && !schema.noDim ? `${schema.name} · knobs dimmed until edit's sound is on the unit — send, or pick a stored pattern` : `${schema.name} · live controls`); return;
    }
    // 1 — is it there?
    const s1 = step(`talking to the ${schema.name}…`);
    try {
      const { values: v, at } = await driver.requestPatch();
      if (at) setCurrent(at.bank, at.prog);
      saved = { ...v }; applyAll(v, { send: false });
      rememberProbe(schema.id, true);
      s1.ok(`${schema.name} is answering${nameParams().length ? ` — “${nameString()}” in the edit buffer` : ""}`);
      // the unit is in another page's mode: open that page (once), or say edits won't be heard
      const mp = byKey.get(schema.modeParam || "sysPanelMode"), unitMode = mp && v[mp.key];
      if (schema.panelMode != null && unitMode != null && unitMode !== schema.panelMode) {
        const other = family(schema.id).find((d) => d.panelMode === unitMode && !d.noFollow), modeName = String(fmt(mp, unitMode)).toLowerCase();
        if (other && followMode) {
          step(`the ${devOf(baseOf(schema.id))?.name ?? schema.name} is in ${modeName} mode — opening the ${other.modeLabel || other.name} page`).ok();
          lsSet(`${baseOf(other.id)}.mode`, other.id);
          setTimeout(() => startConnect(other.id, { follow: false }), 0);
          return;
        }
        modeWarning = `the unit is in ${modeName} mode — edits here aren't heard until it's switched (buttons at the top)`;
      } else modeWarning = "";
      // the channel this page sends program changes on lives in the unit (JV Control Channel)
      const cp = schema.channelParam && v[schema.channelParam];
      if (cp != null && cp < 16) { lsSet(`${schema.id}.ch`, String(cp + 1)); $("#ch").value = cp + 1; }
    } catch (e) {
      rememberProbe(schema.id, false);
      s1.err(`no answer from the ${schema.name} (${e.message})`);
      $("#ctrouble").hidden = false; $("#connect-retry").hidden = false;
      status("check the cables and the synth's settings, then retry", true);
      return;
    }
    // 2 — program names: readable banks every time, ROM banks once ever
    // readable banks: when missing or > 72 h old. ROM banks: once — and a skipped
    // or stopped scan isn't retried for 72 h either (↻ in the dropdown forces one)
    const romTriedAge = (bi) => Date.now() - Number(lsGet(`${schema.id}.romTried.${bi}`, "0"));
    // units with no patch names (EX-8000) have nothing to read
    const todo = !nameParams().length ? [] : navBanks().filter((b) => b.dump || b.bankDump ? namesAge(b.bi) > NAMES_STALE_MS
      : (b.select || b.msb != null || b.lsb != null) && lsGet(`${schema.id}.romScanned.${b.bi}`, "") !== "1" && romTriedAge(b.bi) > NAMES_STALE_MS);
    const total = todo.reduce((t, b) => t + b.count, 0);
    if (total) {
      const haveNames = Object.keys(names()).length > 0;
      $("#connect-skip").hidden = !haveNames; skipNames = false; scanningNames = true;
      const rom = todo.filter((b) => !b.dump && !b.bankDump);
      const s2 = step(`reading program names — ${todo.map((b) => b.label).join(", ")}` + (rom.length ? " (ROM banks are read once: the synth steps through them, then comes back)" : ""));
      const back = { ...cur };
      let done = 0;
      const finished = new Set();
      try {
        for (const b of todo) {
          const ok = await readNames(b.bi, (n) => progress(done + n, total, `${b.label} · ${n} / ${b.count}`));
          done += b.count;
          if (!ok) break;
          finished.add(b.bi);
        }
        s2.ok(skipNames ? "program names — skipped, using the saved ones" : `program names — ${done} read`);
      } catch (e) { s2.err(`program names stopped: ${e.message} — carrying on with what's saved`); }
      // whatever was skipped or stopped waits 72 h before the next automatic try
      for (const b of todo) if (!finished.has(b.bi)) {
        if (b.dump || b.bankDump) namesStamp(b.bi); else lsSet(`${schema.id}.romTried.${b.bi}`, String(Date.now()));
      }
      scanningNames = false; $("#connect-skip").hidden = true;
      if (rom.length) { driver.programChange(back.bank, back.prog); await new Promise((r) => setTimeout(r, midi.drainMs() + 150));
        try { const { values: v } = await driver.requestPatch(); saved = { ...v }; applyAll(v, { send: false }); } catch {} }
    }
    progress(0, 0);
    // 3 — in
    pickBank = null; renderProgramControls(); renderName();
    setView("edit");
    if (modeWarning) status(modeWarning, true);
    else status(`connected · ${nameString() ? `“${nameString()}”` : schema.name}`);
  } finally { connecting = false; }
}

function disconnect() {
  probing++;
  scanningNames = false; skipNames = true;
  allNotesOff();
  closeSetup();
  renderRack();
  status("pick a synth");
}

function goProgram(bank, prog) {
  if (gestureBefore == null && Object.keys(saved).length && JSON.stringify(saved) !== JSON.stringify(values))
    status("left unsaved edits behind — undo brings them back", true);
  prog = Math.min(prog, (banks()[bank]?.count ?? 128) - 1);
  setCurrent(bank, prog);
  Promise.resolve(driver.programChange(bank, prog))
    .catch((e) => status(e.message, true))
    .then(() => setTimeout(() => adoptProgram(bank, prog), midi.drainMs() + 150));
}

// after a program change (ours or the synth's panel): synths whose edit buffer doesn't
// follow program changes (TG-55) read the selected voice from its memory slot, library
// units (Texture Lab) push edit's copy over it; everything else reads the edit buffer
async function adoptProgram(bank, prog) {
  const got = driver.adoptSlot && await driver.adoptSlot(bank, prog).catch(() => null);
  if (!got) return getFromSynth();
  repush();
  if (got.empty && driver.keepsLibrary) {
    if (schema.takeover) { driver.sendPatch(values); return status(`${slotName(bank, prog)} — edit has no copy, so the current controls were sent over the pedal's preset`); }
    setStale(true);
    if (schema.noDim) return status(`${slotName(bank, prog)} — the pedal's own preset; edit has no copy, so the controls show your last sound, not this one (send or store makes them true)`);
    return status(`${slotName(bank, prog)} — the unit's own pattern; edit has no copy, so the dimmed knobs are your last sound, not this one (send or store makes them true)`);
  }
  const before = snapshot();
  saved = { ...got.values }; applyAll(got.values, { send: false }); commitUndo(before);
  setStale(false);
  status(`${slotName(bank, prog)}${nameString() ? ` — “${nameString()}”` : ""}`);
}

// pedals still loading their own preset when edit's copy lands keep the preset (Hedra:
// the PC switched, the CCs ~270 ms later didn't stick; ~400 ms later they did).
// schema.repushMs: send the controls again at each delay after the switch — current
// values, so a knob turned meanwhile survives
let repushTimers = [];
function repush() {
  repushTimers.forEach(clearTimeout);
  const sch = schema;
  repushTimers = (schema.repushMs || []).map((ms) => setTimeout(() => { if (schema === sch) driver.sendPatch(values); }, ms));
}

// library units can't be read: after landing on a pattern edit doesn't hold, its knobs
// stop describing the sound — dim them until edit's values are on the unit again
// (schema.noDim: pedals whose knobs read fine as a guess — Hedra)
function setStale(on) { document.body.classList.toggle("stale", !!on && !!driver?.keepsLibrary && !schema.noDim); }

// ◂ ▸ walk straight through the banks: last program of one → first of the next
function stepProgram(dir) {
  const bs = navBanks(); if (!bs.length) return;
  let i = Math.max(0, bs.findIndex((b) => b.bi === cur.bank)), prog = cur.prog + dir;
  if (prog >= bs[i].count) { i = (i + 1) % bs.length; prog = 0; }
  if (prog < 0) { i = (i - 1 + bs.length) % bs.length; prog = bs[i].count - 1; }
  goProgram(bs[i].bi, prog);
}

// the synth announced a bank/program change from its own panel: CC0/CC32 latch, PC lands
let latched = {};
function followProgram(ev) {
  // bankCCs: units that use CC32 for a sound parameter (PRO-800 VCF velocity) select banks with CC0 alone
  if (ev.type === "cc" && (schema.programs.bankCCs ?? [0, 32]).includes(ev.num)) { latched[ev.num] = ev.val; return true; }
  if (ev.type !== "program") return false;
  const bs = banks();
  let bi = bs.findIndex((b) => !b.backupOnly && (b.msb == null || b.msb === (latched[0] ?? b.msb)) && (b.lsb == null || b.lsb === (latched[32] ?? b.lsb)));
  if (latched[0] == null && latched[32] == null) bi = cur.bank; // no bank select sent: same bank
  setCurrent(bi < 0 ? cur.bank : bi, ev.program); latched = {};
  if (driver.keepsLibrary) adoptProgram(cur.bank, cur.prog); else getFromSynth();
  return true;
}

// ---------- backups ----------
// read every slot (one program dump each — the sound doesn't change) into one
// .syx + a name index in Dropbox; the names also fill the program dropdown
async function createBackup() {
  if (driver.captureBank) return captureBackup();
  if (driver.library) return libraryBackup();
  if (scanning) { scanning = false; return; }
  const readable = banks().map((b, bi) => ({ ...b, bi })).filter((b) => (b.dump || b.bankDump) && b.write);
  if (!readable.length) return status("this synth can't send its programs over MIDI", true);
  scanning = true;
  const btn = $("#backup"), fillEl = btn.querySelector(".pfill"), label = btn.querySelector(".plabel");
  btn.classList.add("running");
  const progress = (n) => { fillEl.style.width = (n / total) * 100 + "%"; label.textContent = `backing up ${n} / ${total} · click to stop`; };
  const known = names(), slots = [], syx = [];
  const slots_push = (label, p, name) => slots.push({ bank: label, program: p + 1, name: name || "(unnamed)" });
  const total = readable.reduce((t, b) => t + b.count, 0);
  let n = 0, failed = 0;
  progress(0);
  for (const { bi, label, count, dump, bankDump } of readable) for (let p = 0; p < count && scanning; p++) {
    try {
      if (!dump && bankDump && driver.requestBank) { // whole bank at once (U-110)
        const slots = await driver.requestBank(bi);
        slots.forEach((sl, q) => { known[slotKey(bi, q)] = sl.name || "(unnamed)"; slots_push(label, q, sl.name); });
        syx.push(...slots[0].syx); n += count; progress(n); break;
      }
      const got = await driver.requestProgram(bi, p);
      const name = got.name ?? (nameParams().map((q) => String.fromCharCode(got.values[q.key] ?? 32)).join("").trim() || "(unnamed)");
      known[slotKey(bi, p)] = name;
      slots.push({ bank: label, program: p + 1, name });
      syx.push(...got.syx);
    } catch { failed++; if (failed > 3 && n < 5) scanning = false; }
    n++;
    progress(n);
    if (n % 8 === 0) status(`backing up… ${n}/${total}`);
  }
  const finished = n === total;
  scanning = false;
  btn.classList.remove("running");
  label.textContent = "create backup";
  // leave the bar full for a beat on success, then reset
  setTimeout(() => { if (!scanning) fillEl.style.width = "0"; }, finished ? 1500 : 0);
  lsSet(`${schema.id}.names`, JSON.stringify(known));
  if (finished) readable.forEach((b) => namesStamp(b.bi));
  pickBank = null; renderProgPick();
  if (!slots.length) return status("the synth isn't answering program requests — check MIDI in + sysex", true);
  if (!finished) return status(`backup stopped at ${n}/${total} — nothing written`, true);
  const at = new Date();
  const stamp = `${schema.name} ${localStamp(at)}`;
  let file;
  try { file = await saveBackup(schema.id, { stamp, at: at.toISOString(), slots, failed, syx }); }
  catch (e) { return status(e.message, true); }
  status(`backed up ${slots.length} programs${failed ? ` (${failed} didn't answer)` : ""} → ${file}`, !!failed);
  refreshBackups();
}

// units that only send their bank when told to on their own panel (G-Force):
// listen, validate every packet, save it like any other backup
let capturing = false;
async function captureBackup() {
  if (capturing) return;
  capturing = true;
  const btn = $("#backup"), fillEl = btn.querySelector(".pfill"), label = btn.querySelector(".plabel");
  btn.classList.add("running"); label.textContent = "waiting — start Utility › User bank to MIDI on the unit";
  try {
    const got = await driver.captureBank((n, of) => { fillEl.style.width = (n / of) * 100 + "%"; label.textContent = `receiving ${n} / ${of}`; });
    const user = banks().findIndex((b) => b.label === "user"), known = names();
    got.names.forEach((nm, i) => { if (user >= 0) known[slotKey(user, i)] = nm || "(unnamed)"; });
    lsSet(`${schema.id}.names`, JSON.stringify(known)); if (user >= 0) namesStamp(user);
    const at = new Date();
    const file = await saveBackup(schema.id, { stamp: `${schema.name} ${localStamp(at)}`, at: at.toISOString(), slots: got.names.map((n, i) => ({ bank: "user", program: i + 1, name: n })), failed: 0, syx: got.syx });
    status(`captured ${got.names.length} presets → ${file}`);
    refreshBackups(); pickBank = null; renderProgPick();
  } catch (e) { status(e.message, true); }
  capturing = false; btn.classList.remove("running"); label.textContent = "capture bank";
  setTimeout(() => { fillEl.style.width = "0"; }, 1500);
}

// units that can't be read (OBNE): the backup is edit's own copy of every slot it stored
async function libraryBackup() {
  const lib = driver.library();
  if (!lib.length) return status("nothing stored from edit yet — store a preset first, then back up", true);
  const at = new Date();
  const slots = lib.map((e) => ({ bank: banks()[e.bi]?.label ?? String(e.bi), program: e.prog + 1, name: e.name || "(unnamed)", values: e.values, storedAt: e.at }));
  let file;
  try {
    if (LOCAL || APP) file = await saveBackup(schema.id, { stamp: `${schema.name} ${localStamp(at)}`, at: at.toISOString(), slots, failed: 0, syx: [] });
    else { file = fileSafe(`${schema.name} ${localStamp(at)}`) + ".json"; download(file, JSON.stringify({ device: schema.id, at: at.toISOString(), slots }, null, 2), "application/json"); file += " (downloaded)"; }
  } catch (e) { return status(e.message, true); }
  status(`backed up edit's copies of ${slots.length} presets → ${file}`);
  refreshBackups();
}

// local date + time for filenames: 2026-09-30 1042
function localStamp(d = new Date()) {
  const p2 = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}${p2(d.getMinutes())}`;
}

// ---------- backups ----------
// run locally (server.mjs) they're written into the Dropbox rack folder. on
// the site there's no server: they download, and this browser keeps a list
let LOCAL = false;
const backupLog = (id) => { try { return JSON.parse(lsGet(`${id}.backups`, "[]")); } catch { return []; } };
function download(name, bytes, type = "application/octet-stream") {
  const a = h("a", { href: URL.createObjectURL(new Blob([bytes], { type })), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
const fileSafe = (s) => String(s).replace(/[^\w .\-()+#]/g, "_").trim().slice(0, 80) || "untitled";

async function listBackups(id) {
  if (APP) return rackCall("rack_list_backups", { folder: folderOf(id) });
  if (LOCAL) return (await fetch(`api/backups/${id}`)).json();
  return { dir: "on the web, backups download to this computer — the list is what this browser saved", backups: backupLog(id) };
}

// edit.app: files live in Dropbox __RACK/<synth>/ like server.mjs writes them. The
// folder is found per machine; if it can't be, ask once (rack_pick_root) and retry
const folderOf = (id) => { const d = devices.find((x) => x.id === id); return d?.folder || d?.name || id; };
// ---------- save as Sequence instrument ----------
// a pointer, not the sound: Sequence's MIDI instrument (sequencer/src/instruments/library.ts)
// is port + channel + bank/program, written as <id>.midiinstrument into Sequence's
// INSTRUMENTS folder beside __RACK. Picking it on a track calls the program up on the synth,
// so the sound has to be stored there.
const ROLES = ["drum", "bass", "lead", "pad", "texture"];
let sqRole = lsGet("seq.role", "lead"), sqSeq = 0;
const slug = (s) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const keySound = () => { const p = byKey.get(keyWave(selKey)); return p?.options ? String(fmt(p, values[p.key])).replace(/^[a-z]\d\d\s+/i, "") : ""; };
const presetName = () => schema.keyRange ? [nameString(), fmt({ display: "note" }, selKey), schema.keyMarks?.[selKey] ?? keySound()].filter(Boolean).join(" ")
  : schema.partCount ? partPatch(selPart).name || `part ${selPart}`
  : nameString() || (navBanks().length ? slotName(cur.bank, cur.prog) : "");

// what the instrument file will hold, and why the program might be left out
function instrumentDraft() {
  const ch = noteChannel();
  // a drum key: the kit's channel, that one note
  if (schema.keyRange) {
    const label = $("#sq-name").value.trim();
    return { label, id: slug(label), port: midi.output?.name || null, ch, pointer: null, note: selKey, why: "key" };
  }
  // a performance part: the part's channel, and its patch called up there (bank select + PC)
  if (schema.partCount) {
    const pp = partPatch(selPart), label = $("#sq-name").value.trim();
    // D-110 (partProgram false): a part's tone can't be called up by program change
    const pointer = schema.partProgram !== false && pp.b && pp.num < 128 ? { ch, msb: pp.b.msb ?? null, lsb: pp.b.lsb ?? null, program: pp.num } : null;
    return { label, id: slug(label), port: midi.output?.name || null, ch, pointer, part: selPart, what: `${pp.label}${pp.name ? ` ${pp.name}` : ""}`,
      rxpc: values[`p${selPart}RxPC`] === 1, why: pointer ? null : schema.partProgram === false ? "patchpart" : "part" };
  }
  const p = navBanks().length ? driver.pointer?.(cur.bank, cur.prog) ?? null : null;
  const usable = p && p.ch === ch;
  const label = $("#sq-name").value.trim();
  return {
    label, id: slug(label), port: midi.output?.name || null, ch,
    pointer: usable ? p : null,
    why: !navBanks().length ? "none" : !p ? "select" : !usable ? "channel" : null,
  };
}

function openInstrument() {
  if (!midi.output) return status("pick the synth's MIDI out first — the instrument plays on that port", true);
  $("#sq-name").value = [devOf(baseOf(schema.id))?.name ?? schema.name, presetName()].filter(Boolean).join(" - ");
  sqRole = schema.keyRange ? "drum" : lsGet("seq.role", "lead"); // drum keys default to drum; other pages keep the last pick
  $("#sq-roles").replaceChildren(...ROLES.map((r) => h("button", { "data-r": r, onclick: () => { sqRole = r; describeInstrument(); } }, r)));
  $("#seqdlg").showModal();
  describeInstrument();
}

async function describeInstrument() {
  const my = ++sqSeq, d = instrumentDraft();
  document.querySelectorAll("#sq-roles button").forEach((b) => b.classList.toggle("on", b.dataset.r === sqRole));
  $("#sq-go").disabled = !d.id;
  const msg = $("#sq-msg");
  msg.replaceChildren("Plays on ", h("b", {}, d.port), ` · ch ${d.ch + 1}. `);
  if (d.pointer) {
    const { msb, lsb, program } = d.pointer;
    const bank = msb != null && lsb != null ? `bank ${msb}/${lsb} · ` : msb != null ? `bank ${msb} · ` : lsb != null ? `bank lsb ${lsb} · ` : "";
    msg.append("Picking it on a track calls up ", h("b", {}, d.what ?? slotName(cur.bank, cur.prog)), d.part ? ` on part ${d.part}` : "", ` (${bank}program change ${program}). `);
    if (d.part && !d.rxpc) msg.append("Part ", String(d.part), "'s receive program change (pc) is off, so the JV ignores that — turn it on in the part's row and store the performance. ");
    if (d.part) msg.append("The JV has to be in performance mode with this performance loaded. ");
    const dirty = !d.part && Object.keys(saved).length && schema.params.some((p) => saved[p.key] !== values[p.key]);
    if (dirty && driver.writeProgram) msg.append("Your edits aren't stored on the synth yet: store them to that slot, or Sequence calls up the stored version. ");
  } else if (d.why === "none") msg.append("This unit has no programs edit can pick, so Sequence plays it as it's set. ");
  else if (d.why === "channel") msg.append("Its programs change on a different channel from its notes, so Sequence plays it without calling a program up. ");
  else if (d.why === "key") msg.append("Every step plays ", h("b", {}, fmt({ display: "note" }, d.note)), ` (note ${d.note}) — ${schema.keyNote || "this key of whatever kit part 10 has loaded, so store the kit and the performance."} `);
  else if (d.why === "patchpart") msg.append(`Sequence plays part ${schema.rhythmLabel && d.part === schema.rhythmPart ? schema.rhythmLabel : d.part} as the current patch sets it up — store the patch so it's there after a power cycle. `);
  else if (d.why === "part") msg.append(`Part ${d.part}'s patch is on a card or expansion board Sequence can't call up, so it plays whatever the part has loaded. `);
  else msg.append("Sequence can't call up this unit's programs (it doesn't use plain bank select + program change), so it plays whatever is loaded. ");
  if (!d.id) return;
  try {
    const exists = await rackCall("rack_instrument_exists", { id: d.id });
    if (my === sqSeq && exists) msg.append("Replaces Sequence's instrument ", h("b", {}, d.id), ".");
  } catch (e) { if (my === sqSeq) msg.append(h("b", {}, e.message)); }
}

async function saveInstrument() {
  const d = instrumentDraft();
  if (!d.id) return;
  if (!schema.keyRange) lsSet("seq.role", sqRole);
  const instrument = {
    id: d.id, label: d.label, role: sqRole, channel: d.ch, portName: d.port,
    program: d.pointer?.program ?? null, bankMSB: d.pointer?.msb ?? null, bankLSB: d.pointer?.lsb ?? null,
    fixedNote: d.note ?? null,
  };
  try {
    await rackCall("rack_save_instrument", { id: d.id, json: JSON.stringify({ schema: "newspeech.midiinstrument", version: 1, instrument }, null, 2) + "\n" });
    $("#seqdlg").close();
    status(`saved “${d.label}” to Sequence's instruments — it shows up when Sequence is next in front`);
  } catch (e) { $("#sq-msg").append(h("b", {}, e.message)); }
}

async function rackCall(cmd, args) {
  try { return await invoke(cmd, args); }
  catch (e) {
    if (!/no rack folder/i.test(String(e))) throw new Error(String(e));
    status("pick your Dropbox __RACK folder — edit keeps backups and pedal libraries there");
    if (!(await invoke("rack_pick_root"))) throw new Error("no rack folder picked — backups and libraries can't be saved");
    return invoke(cmd, args);
  }
}
// the pedal library (OBNE: edit's copy is the record) — Dropbox wins; a first run
// on a machine with only a browser copy uploads it
async function pullLibrary(id) {
  try {
    const txt = await rackCall("rack_read_library", { folder: folderOf(id) });
    if (txt) { lsSet(`${id}.library`, txt); namesFromLibrary(JSON.parse(txt)); }
    else { const local = lsGet(`${id}.library`, null); if (local) await pushLibrary(id, local); }
  } catch (e) { status(`couldn't read the library from Dropbox: ${e.message}`, true); }
}
// the slot list reads the names cache, which only store fills — rebuild it from the
// library so presets stored (or renamed) on another machine list under their names
function namesFromLibrary(lib) {
  const chars = schema.params.filter((p) => p.display === "char");
  if (!chars.length) return;
  const known = names();
  for (const [k, e] of Object.entries(lib)) known[k] = chars.map((p) => String.fromCharCode(e.values?.[p.key] ?? 32)).join("").trim() || "(unnamed)";
  lsSet(`${schema.id}.names`, JSON.stringify(known));
}
async function pushLibrary(id, json) {
  try { await rackCall("rack_write_library", { folder: folderOf(id), json }); }
  catch (e) { status(`couldn't save the library to Dropbox: ${e.message}`, true); }
}

// whole memory: every slot's dump in one .syx (any sysex tool can send it back)
async function saveBackup(id, body) {
  if (APP) return rackCall("rack_save_backup", { folder: folderOf(id), device: id, body });
  if (LOCAL) {
    const r = await fetch(`api/backups/${id}`, { method: "PUT", body: JSON.stringify(body) });
    if (!r.ok) throw new Error("writing the backup failed: " + (await r.text()));
    return (await r.json()).file;
  }
  const file = fileSafe(body.stamp) + ".syx";
  download(file, new Uint8Array(body.syx));
  lsSet(`${id}.backups`, JSON.stringify([{ file, at: body.at, count: body.slots.length, failed: body.failed }, ...backupLog(id)].slice(0, 20)));
  return file + " (downloaded)";
}

// one slot, just before store overwrites it
async function saveSlotBackup(id, name, body) {
  if (APP) return rackCall("rack_save_slot_backup", { folder: folderOf(id), name, body });
  if (LOCAL) {
    const r = await fetch(`api/backup/${id}/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify(body) });
    if (!r.ok) throw new Error("backup failed: " + (await r.text()));
    return;
  }
  if (body.syx?.length) download(fileSafe(name) + ".syx", new Uint8Array(body.syx));
  else download(fileSafe(name) + ".json", JSON.stringify(body, null, 2), "application/json");
}

async function refreshBackups() {
  const { dir, backups } = await listBackups(schema.id);
  $("#backupdir").textContent = dir;
  $("#backups").replaceChildren(...(backups.length ? backups.map((b) =>
    h("li", {}, b.file, h("span", { class: "dim" }, ` · ${b.count} programs${b.failed ? ` · ${b.failed} missing` : ""}`)))
    : [h("li", { class: "dim" }, "no backups yet")]));
}

// ---------- store to a slot ----------
// overwrites a program on the synth: read the slot first (shows what's being
// replaced + becomes a slot backup in backups/slots/), write, then read it back
let stTarget = null, stOld = null, stSeq = 0;

function openStore() {
  const writable = navBanks().filter((b) => b.write);
  stTarget = writable.some((b) => b.bi === cur.bank) ? { ...cur } : { bank: writable[0].bi, prog: cur.prog };
  // read-only banks show too, disabled — so it's clear why they can't be picked
  $("#st-banks").replaceChildren(...navBanks().map((b) => b.write
    ? h("button", { "data-b": b.bi, onclick: () => { stTarget.bank = b.bi; readTarget(); } }, b.label)
    : h("button", { disabled: true, class: "rom", title: `${b.label} is ROM — it can't be written. Store edits into a writable bank.` }, `${b.label} · rom`)));
  $("#storedlg").showModal();
  readTarget();
}

async function readTarget() {
  const my = ++stSeq;
  document.querySelectorAll("#st-banks button").forEach((b) => b.classList.toggle("on", Number(b.dataset.b) === stTarget.bank));
  $("#st-prog").value = stTarget.prog + progBase();
  $("#st-go").disabled = true; stOld = null;
  $("#st-prog").min = progBase(); $("#st-prog").max = banks()[stTarget.bank].count - 1 + progBase();
  const where = slotName(stTarget.bank, stTarget.prog);
  $("#st-msg").textContent = `reading what's in ${where}…`;
  try {
    const old = await driver.requestProgram(stTarget.bank, stTarget.prog);
    if (my !== stSeq) return;
    stOld = old;
    const oldName = old.empty ? "(empty)" : nameParams().map((q) => String.fromCharCode(old.values[q.key] ?? 32)).join("").trim() || "(unnamed)";
    stOld.name = oldName;
    $("#st-msg").innerHTML = "";
    // units whose memory edit can't write (Texture Lab): the library is the store
    if (driver.keepsLibrary) $("#st-msg").append(old.empty ? "Keep " : "Replace ", ...(old.empty ? [] : [h("b", {}, `“${oldName}”`), " with "]),
      h("b", {}, `“${nameString() || "untitled"}”`), ` as ${where} in edit. Selecting ${where} loads the unit's pattern and pushes this sound over it — nothing on the unit needs touching.`,
      old.empty ? "" : " The old one is backed up first.");
    else if (old.empty && driver.canRead === false) $("#st-msg").append("Write ", h("b", {}, `“${nameString() || "untitled"}”`), ` into ${where}. edit has no copy of this slot, and the pedal can't be read — whatever it holds there is replaced.`);
    else if (old.empty) $("#st-msg").append("Write ", h("b", {}, `“${nameString() || "untitled"}”`), ` into ${where} — it's empty, nothing to back up.`);
    else $("#st-msg").append("Write ", h("b", {}, `“${nameString() || "untitled"}”`), ` into ${where}, replacing `, h("b", {}, `“${oldName}”`),
      ". The old one is backed up first.");
    $("#st-go").disabled = false;
  } catch (e) {
    if (my !== stSeq) return;
    $("#st-msg").textContent = `couldn't read ${where} (${e.message}) — not storing without a backup.`;
  }
}

async function doStore() {
  const { bank, prog } = stTarget, where = slotName(bank, prog);
  $("#st-go").disabled = true;
  try {
    if (!stOld.empty) {
      $("#st-msg").textContent = "backing up the old program…";
      await saveSlotBackup(schema.id, `${localStamp()} slot ${banks()[bank].label}-${pad3(prog)} ${stOld.name}`,
        { device: schema.id, slot: { bank, prog }, name: stOld.name, values: stOld.values, syx: stOld.syx });
    }

    $("#st-msg").textContent = `writing ${where}…`;
    const sent = await driver.writeProgram(bank, prog, values);
    driver.forgetBank?.();
    await new Promise((res) => setTimeout(res, midi.drainMs() + 400));
    const back = await driver.requestProgram(bank, prog);
    if (!driver.sameProgram(sent, back.data)) throw new Error(`read ${where} back and it doesn't match — check the synth's memory / exclusive protect`);

    const known = names(); known[slotKey(bank, prog)] = nameString() || "(unnamed)";
    lsSet(`${schema.id}.names`, JSON.stringify(known));
    saved = snapshot(); applyAll(values, { send: false });
    setStale(false);
    pickBank = null; renderProgPick();
    $("#storedlg").close();
    // JV drums: point part 10 at the kit just stored, so reloading the performance keeps it
    if (schema.storeSelects) { driver.programChange(bank, prog); setCurrent(bank, prog); }
    const how = driver.keepsLibrary ? "kept in edit's library" : driver.canRead === false ? "saved on the pedal (it can't confirm) · edit's copy kept" : "verified";
    status(`stored “${nameString()}” in ${where} — ${how}` + (stOld.empty ? "" : ` · old “${stOld.name}” backed up`)
      + (schema.storeSelects ? ` · ${schema.storeSelects}` : ""));
  } catch (e) {
    $("#st-msg").textContent = e.message;
    $("#st-go").disabled = false;
  }
}

function openSetup() { $("#setup").hidden = false; }
function closeSetup() { $("#setup").hidden = true; }

function usePorts() {
  midi.usePorts(portId(schema.id), $("#in").value, $("#out").value);
  telemetry();
}

// bottom-right readout, like the plugins' [NS-AE] block
function telemetry() {
  const port = midi.output?.name || "no output";
  $("#tele-dev").textContent = `[NS-EDIT] ${schema.name} · ${schema.params.length} params`;
  $("#tele-port").firstChild.textContent = `${port} · ch ${channel() + 1} · ${schema.transport}`;
  $("#conninfo").textContent = `${midi.input?.name || "no input"} → ${port} · ch ${channel() + 1}`;
}

function barcode() {
  const svg = $("#barcode"); let x = 0, out = "";
  while (x < 480) { const w = 1 + Math.floor(Math.random() * 4); if (Math.random() > 0.35) out += `<rect x="${x}" y="0" width="${w}" height="16" fill="#6a6a6a"/>`; x += w + 1 + Math.floor(Math.random() * 3); }
  svg.innerHTML = out;
}

function doUndo() { if (!undo.length) return; redo.push(snapshot()); applyAll(undo.pop()); status("undo"); }
function doRedo() { if (!redo.length) return; undo.push(snapshot()); applyAll(redo.pop()); status("redo"); }
function toggleCompare() {
  if (compareSnapshot) { applyAll(compareSnapshot); compareSnapshot = null; $("#ab").classList.remove("on"); status("back to your edit"); }
  else { if (!Object.keys(saved).length) return status("nothing read from the synth yet to compare against — hit get", true);
    compareSnapshot = snapshot(); applyAll(saved); $("#ab").classList.add("on"); status("hearing the version on the synth — press again to return"); }
}

// computer keyboard plays notes (a–k row, z/x octave); space holds; l = setup
addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#setup").hidden) { e.preventDefault(); return closeSetup(); }
  if (view !== "edit") return;
  if (e.target.matches("input[type=text], input:not([type]), select") || e.metaKey || e.ctrlKey) {
    if ((e.metaKey || e.ctrlKey) && e.key === "z") { e.preventDefault(); e.shiftKey ? doRedo() : doUndo(); }
    return;
  }
  if (e.repeat) return;
  if (e.key === " ") { e.preventDefault(); return toggleHold(); }
  if (e.key === "z") { octave = Math.max(0, octave - 1); return status(`octave ${octave}`); }
  if (e.key === "x") { octave = Math.min(8, octave + 1); return status(`octave ${octave}`); }
  if (e.key === "l") return $("#setup").hidden ? openSetup() : closeSetup();
  if (e.key === "[") return stepProgram(-1);
  if (e.key === "]") return stepProgram(1);
  if (e.key in KEYS) noteOn(e.key, 12 * octave + 12 + KEYS[e.key]);
});
addEventListener("keyup", (e) => {
  if (e.key in KEYS) noteOff(e.key);
});
// keyups are lost once the window loses focus — release everything rather than leave notes stuck
addEventListener("blur", allNotesOff);

boot();
