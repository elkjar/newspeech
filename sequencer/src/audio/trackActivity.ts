// Which tracks are sounding right now: the ring around each track's record
// button. Sequence's own voices are reported by the engine with their level
// (`audio:voices`, about 30 times a second while anything sounds), so a voice that never ends shows for as long as it
// runs. Instrument rows count the MIDI notes sent and not yet ended.

import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

let voices: ReadonlyMap<string, number> = new Map(); // level in dB
const midiNotes = new Map<string, number>();
const listeners = new Set<() => void>();
let listening = false;

const notify = () => listeners.forEach((l) => l());

export function midiNoteStarted(trackId: string): void {
  midiNotes.set(trackId, (midiNotes.get(trackId) ?? 0) + 1);
  notify();
}

export function midiNoteEnded(trackId: string): void {
  const left = (midiNotes.get(trackId) ?? 0) - 1;
  if (left > 0) midiNotes.set(trackId, left);
  else midiNotes.delete(trackId);
  notify();
}

export function isTrackSounding(trackId: string): boolean {
  return voices.has(trackId) || midiNotes.has(trackId);
}

// Ring brightness, 0..1, or null when the track is silent. A MIDI note out is
// solid: its sound never comes back here to be measured. A running voice never
// goes under QUIET, so a stuck one shows however quiet it is.
const QUIET = 0.45;
const LOW_DB = -42;
const HIGH_DB = -6;

export function trackRing(trackId: string): number | null {
  if (midiNotes.has(trackId)) return 1;
  const db = voices.get(trackId);
  if (db === undefined) return null;
  const t = Math.min(1, Math.max(0, (db - LOW_DB) / (HIGH_DB - LOW_DB)));
  return QUIET + (1 - QUIET) * t;
}

export function subscribeTrackActivity(cb: () => void): () => void {
  listeners.add(cb);
  if (!listening && isTauri()) {
    listening = true;
    // Kept for the life of the page: every track row shares it.
    void listen<[string, number][]>('audio:voices', (e) => setVoices(e.payload));
  }
  return () => {
    listeners.delete(cb);
  };
}

export function setVoices(levels: [string, number][]): void {
  voices = new Map(levels);
  notify();
}
