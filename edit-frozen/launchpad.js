// Launchpad X as edit's keyboard. Picked as "keyboard in", the pad is put in Programmer
// Mode and laid out like Sequence's tilt page (PLAY): the pad turned 90° left, each row
// one octave of the chosen scale, bottom row = octave 1 (root at C1 = MIDI 24), roots
// bright, other scale notes dim, held pads lit, velocity from the pads. The physical
// right column (the top row once turned) has panic on slot 6, where Sequence keeps it.
// Same port rules as Sequence (sequencer/src/midi/launchpad.ts): the "LPX MIDI" pair, never
// "LPX DAW" (pad presses only arrive on MIDI).

const HDR = [0xf0, 0x00, 0x20, 0x29, 0x02, 0x0c];
const PROGRAMMER_ON = [...HDR, 0x0e, 0x01, 0xf7];
const PROGRAMMER_OFF = [...HDR, 0x0e, 0x00, 0xf7];
const MIDI_TOKEN = /(?:^|[\s_-])midi(?:[\s_-]|#|$)/i;
const DAW_TOKEN = /(?:^|[\s_-])daw(?:[\s_-]|#|$)/i;

// Sequence's scale list (sequencer/src/audio/scale.ts) minus chromatic: 12 notes don't fit
// an 8-pad octave row
export const SCALES = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  "harmonic-minor": [0, 2, 3, 5, 7, 8, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  pentatonic: [0, 2, 4, 7, 9],
  "minor-pentatonic": [0, 3, 5, 7, 10],
  blues: [0, 3, 5, 6, 7, 10],
};
export const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

// Sequence's keyboard levels
const ROOT = 50, NOTE = 16, HELD = 120, PANIC = 50;
const PANIC_SLOT = 6;

const isLaunchpadName = (name) => /launchpad x/i.test(name || "");
// a Launchpad port edit can play from: the MIDI pair, or (no MIDI-named port) anything but DAW
function surfacePorts(ports) {
  const lp = ports.filter((p) => isLaunchpadName(p.name));
  const midi = lp.filter((p) => MIDI_TOKEN.test(p.name));
  return midi.length ? midi : lp.filter((p) => !DAW_TOKEN.test(p.name));
}

// note for the grid pad at turned (row, col); row 0 = top once turned
export function padMidi(row, col, root, scale) {
  const iv = SCALES[scale] || SCALES.minor, n = iv.length;
  const degree = (7 - row) * n + col;
  return 24 + (((root % 12) + 12) % 12) + Math.floor(degree / n) * 12 + iv[degree % n];
}
// past the scale's octave note the pad is dead (pentatonic rows don't spill into the next)
export const padLive = (col, scale) => col <= (SCALES[scale] || SCALES.minor).length;
const padLevel = (row, col, scale) => !padLive(col, scale) ? 0 : col % (SCALES[scale] || SCALES.minor).length === 0 ? ROOT : NOTE;

// turned (row, col) ↔ the Programmer Mode note number of the physical pad.
// Turning left moves physical column c to turned row 7-c, physical row r to turned col r.
export const padNote = (row, col) => (8 - col) * 10 + (7 - row) + 1;
export function notePad(note) {
  const pr = 8 - Math.floor(note / 10), pc = (note % 10) - 1;
  if (pr < 0 || pr > 7 || pc < 0 || pc > 7) return null;
  return { row: 7 - pc, col: pr };
}
const sideCC = (j) => 89 - j * 10; // physical right column, top → bottom

export class LaunchpadKeys {
  // play(id, midi, vel) / stop(id) / panic(): the editor's held-note set
  constructor(midi, { play, stop, panic, get, set }) {
    Object.assign(this, { midi, play, stop, panic });
    this.out = null;
    this.held = new Map(); // note number → id it plays under
    this.root = +get("lp.root", 0) || 0;
    this.scale = SCALES[get("lp.scale", "")] ? get("lp.scale", "") : "minor";
    this.save = set;
  }

  get active() { return !!this.out; }

  // re-resolve after the keyboard pick or the port list changes; a replugged pad comes back
  // in Programmer Mode with its layout
  sync() {
    const inp = this.midi.kbdIn;
    let out = null;
    if (inp && isLaunchpadName(inp.name)) {
      const i = surfacePorts(this.midi.inputs()).findIndex((p) => p.id === inp.id);
      out = i >= 0 ? surfacePorts(this.midi.outputs())[i] || null : null;
    }
    if (this.out && this.out !== out) this.release();
    this.out = out;
    if (out) { out.send(PROGRAMMER_ON); this.draw(); }
  }

  // hand the pad back: notes off, lights off, out of Programmer Mode
  release() {
    this.stopAll();
    const out = this.out;
    this.out = null;
    if (!out || !this.midi.outputs().includes(out)) return; // unplugged: nothing to tell it
    const off = [];
    for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) off.push(3, padNote(r, c), 0, 0, 0);
    for (let j = 0; j < 8; j++) off.push(3, sideCC(j), 0, 0, 0, 3, 91 + j, 0, 0, 0);
    out.send([...HDR, 0x03, ...off, 0xf7]);
    out.send(PROGRAMMER_OFF);
  }

  setKey(root, scale) {
    this.stopAll();
    this.root = root;
    if (SCALES[scale]) this.scale = scale;
    this.save("lp.root", String(this.root));
    this.save("lp.scale", this.scale);
    this.draw();
  }

  draw() {
    if (!this.out) return;
    const specs = [];
    const lit = (note, v) => specs.push(3, note, v, v, v);
    for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
      const n = padNote(r, c);
      lit(n, this.held.has(n) ? HELD : padLevel(r, c, this.scale));
    }
    for (let j = 0; j < 8; j++) { lit(sideCC(j), j === PANIC_SLOT ? PANIC : 0); lit(91 + j, 0); }
    this.out.send([...HDR, 0x03, ...specs, 0xf7]);
  }

  light(note, v) { this.out?.send([...HDR, 0x03, 3, note, v, v, v, 0xf7]); }

  stopAll() {
    for (const id of this.held.values()) this.stop(id);
    this.held.clear();
  }

  // every message from the pad lands here; pressure and the other buttons go nowhere
  // (velocity only, as in Sequence). canPlay = a synth page is open.
  handle(data, canPlay) {
    const kind = data[0] & 0xf0;
    if (kind === 0xb0) {
      if (data[1] === sideCC(PANIC_SLOT) && data[2] > 0) { this.stopAll(); this.panic(); this.draw(); }
      return;
    }
    if (kind !== 0x90 && kind !== 0x80) return;
    const pad = notePad(data[1]);
    if (!pad) return;
    const down = kind === 0x90 && data[2] > 0;
    if (!down) {
      const id = this.held.get(data[1]);
      if (id == null) return;
      this.held.delete(data[1]);
      this.stop(id);
      this.light(data[1], padLevel(pad.row, pad.col, this.scale));
      return;
    }
    if (!canPlay || !padLive(pad.col, this.scale) || this.held.has(data[1])) return;
    const id = `lp:${data[1]}`;
    this.held.set(data[1], id);
    this.play(id, padMidi(pad.row, pad.col, this.root, this.scale), data[2]);
    this.light(data[1], HELD);
  }
}
