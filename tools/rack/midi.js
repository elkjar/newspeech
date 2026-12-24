// Web MIDI plumbing: port picking (persisted), a paced output queue so old
// units don't choke, and an NRPN/SysEx input parser.

import { APP, tauriMidiAccess } from "./tauri.js";

const LS = "rack.";
const lsGet = (k, d) => { try { return localStorage.getItem(LS + k) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(LS + k, v); } catch {} };

export class Midi {
  constructor() {
    this.access = null;
    this.input = null;
    this.output = null;
    this.gapMs = 2;           // min spacing between outgoing messages (per device)
    this.nextSlot = 0;        // performance.now() time the next message may go out
    this.listeners = new Set();
    this.sysexWaiters = [];
    this.latest = new Map();  // sendLatest: status byte → { last, next, timer }
    this.nrpnState = {};      // per channel: { pMsb, pLsb, vMsb, timer }
  }

  async init() {
    // edit.app: native MIDI behind a Web MIDI-shaped access object (tauri.js)
    this.access = APP ? await tauriMidiAccess() : await navigator.requestMIDIAccess({ sysex: true });
    this.access.onstatechange = () => { this.useKeyboard(this.savedKeyboard()); this.onPorts?.(); };
    this.useKeyboard(this.savedKeyboard());
  }

  inputs() { return [...this.access.inputs.values()]; }
  outputs() { return [...this.access.outputs.values()]; }

  // ports are remembered per device id so each synth keeps its cable
  usePorts(deviceId, inId, outId) {
    const prev = this.input;
    this.input = this.access.inputs.get(inId) || null;
    this.output = this.access.outputs.get(outId) || null;
    for (const l of this.latest.values()) clearTimeout(l.timer);
    this.latest.clear();      // another synth hasn't heard the last bend
    this.bindInputs(prev);
    lsSet(`${deviceId}.in`, inId || "");
    lsSet(`${deviceId}.out`, outId || "");
  }
  savedPorts(deviceId) { return { in: lsGet(`${deviceId}.in`, ""), out: lsGet(`${deviceId}.out`, "") }; }

  // the keyboard input is global (not per synth): its messages go to onKeyboard, which plays
  // whichever synth is open. Re-resolved on every port change so a replugged keyboard comes back.
  useKeyboard(inId) {
    const prev = this.kbdIn;
    this.kbdIn = this.access.inputs.get(inId) || null;
    lsSet("kbd.in", inId || "");
    if (this.kbdIn !== prev) this.bindInputs(prev);
  }
  savedKeyboard() { return lsGet("kbd.in", ""); }

  // one handler per port (edit.app's bridge keeps one per port name), so the synth's input and
  // the keyboard input share it when they're the same port — and then the keyboard isn't
  // forwarded, or the synth's own keys would play it twice
  bindInputs(prev) {
    if (prev && prev !== this.input && prev !== this.kbdIn) prev.onmidimessage = null;
    for (const p of new Set([this.input, this.kbdIn])) if (p) p.onmidimessage = (e) => {
      if (p === this.input) this.receive(e.data);
      else this.onKeyboard?.(e.data);
    };
  }

  send(bytes) {
    if (!this.output) return false;
    const now = performance.now();
    const at = Math.max(now, this.nextSlot);
    // sysex takes ~0.32 ms/byte on the wire at 31250 baud — space by length too
    this.nextSlot = at + this.gapMs + bytes.length * 0.32;
    this.output.send(bytes, at);
    return true;
  }

  // live playing: out now, not behind the paced queue. gapMs is there for patch data (20 ms
  // on a JV-1080), and played notes spaced like that lag, more with every message behind them
  sendLive(bytes) {
    if (!this.output) return false;
    this.output.send(bytes, performance.now());
    return true;
  }

  // bend and pressure: only the newest value matters, so at most one per 10 ms per kind and
  // channel, always ending on the last one. A noisy wheel can't flood the synth
  sendLatest(bytes) {
    const st = bytes[0], key = (st & 0xf0) === 0xa0 ? `${st}:${bytes[1]}` : st;
    // a wheel at rest jitters around the middle: call that the middle (about 5 cents either
    // side on the usual 2-semitone bend)
    if ((st & 0xf0) === 0xe0 && Math.abs(((bytes[2] << 7) | bytes[1]) - 8192) < 192) bytes = [st, 0, 64];
    const s = this.latest.get(key) || {};
    this.latest.set(key, s);
    if (String(bytes) === String(s.next || s.last)) return;
    s.next = bytes;
    if (s.timer) return;
    const go = () => {
      s.timer = null;
      if (!s.next) return;
      const b = s.next;
      s.next = null;
      if (String(b) === String(s.last)) return;
      s.last = b;
      this.sendLive(b);
      s.timer = setTimeout(go, 10);
    };
    go();
  }

  // how long until everything queued has gone out
  drainMs() { return Math.max(0, this.nextSlot - performance.now()); }

  cc(ch, num, val) { this.send([0xb0 | ch, num & 127, val & 127]); }
  noteOn(ch, note, vel = 100) { this.sendLive([0x90 | ch, note & 127, vel & 127]); }
  noteOff(ch, note) { this.sendLive([0x80 | ch, note & 127, 0]); }

  nrpn(ch, param, value) {
    this.cc(ch, 99, param >> 7);
    this.cc(ch, 98, param & 127);
    this.cc(ch, 6, value >> 7);
    this.cc(ch, 38, value & 127);
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(ev) { for (const fn of this.listeners) fn(ev); }

  // resolve with the next sysex message matching `match(bytes)`
  waitSysex(match, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      const w = { match, resolve };
      this.sysexWaiters.push(w);
      setTimeout(() => {
        const i = this.sysexWaiters.indexOf(w);
        if (i >= 0) { this.sysexWaiters.splice(i, 1); reject(new Error("no reply (timeout)")); }
      }, timeoutMs);
    });
  }

  receive(data) {
    const st = data[0];
    this.heardAt = performance.now(); // anything at all, clock included: drivers with no request use it as presence
    if (st === 0xf0) {
      const i = this.sysexWaiters.findIndex((w) => w.match(data));
      if (i >= 0) this.sysexWaiters.splice(i, 1)[0].resolve(data);
      this.emit({ type: "sysex", data });
      return;
    }
    if (st >= 0xf8) return; // clock / active sensing
    const kind = st & 0xf0, ch = st & 0x0f;
    if (kind === 0xb0) return this.receiveCC(ch, data[1], data[2]);
    if (kind === 0x90 || kind === 0x80) this.emit({ type: "note", ch, note: data[1], vel: kind === 0x90 ? data[2] : 0 });
    if (kind === 0xc0) this.emit({ type: "program", ch, program: data[1] });
  }

  receiveCC(ch, num, val) {
    const s = (this.nrpnState[ch] ||= {});
    const flush = () => {
      clearTimeout(s.timer); s.timer = null;
      if (s.pMsb == null || s.pLsb == null || s.vMsb == null) return;
      this.emit({ type: "nrpn", ch, param: (s.pMsb << 7) | s.pLsb, value: (s.vMsb << 7) | (s.vLsb ?? 0) });
      s.vMsb = s.vLsb = null;
    };
    if (num === 99) { s.pMsb = val; s.vMsb = s.vLsb = null; return; }
    if (num === 98) { s.pLsb = val; s.vMsb = s.vLsb = null; return; }
    // CC6/38 are data entry only while an NRPN is open — otherwise they're plain
    // CCs (Texture Lab: CC38 = POSITION)
    if (num === 6 && s.pMsb != null && s.pLsb != null) {
      s.vMsb = val; s.vLsb = null;
      // most senders follow with CC38; flush without it if it never comes
      clearTimeout(s.timer); s.timer = setTimeout(flush, 8);
      return;
    }
    if (num === 38 && s.timer) { s.vLsb = val; return flush(); }
    this.emit({ type: "cc", ch, num, val });
  }
}
