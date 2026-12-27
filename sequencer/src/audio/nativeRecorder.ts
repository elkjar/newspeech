// Native recorder bridge. Subscribes to the store's `armed && playing`
// edge and drives the Rust recorder on transitions. Audio path lives
// entirely in Rust — no IPC for sample bytes, no WebAudio worklet, no
// main-thread encoding.
//
// Two modes, selected by the `multitrack` ("multi") flag:
//   • off → one combined "quick mix" WAV (audio_start_recording_combined).
//   • on  → the full stems suite (audio_start_recording_stems): master + fx
//           + reverb + delay bus WAVs + one dry WAV per track, sample-locked,
//           plus one .mid per external-MIDI destination (midiCapture.ts).

import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useSequencerStore } from '../state/store';
import { sourceLabel } from '../instruments/library';
import { getConfiguredRecordingsDir } from './recorderConfig';
import { engineSampleRate, engineTimeToPerfMs } from './engineClock';
import { beginMidiCapture, endMidiCapture, type SampleTrackFile } from './midiCapture';
import {
  startRecordingCombined,
  stopRecordingCombined,
  startRecordingStems,
  stopRecordingStems,
} from './nativeEngine';

let unsubscribe: (() => void) | null = null;
let unlistenFinalized: UnlistenFn | null = null;
let lastArmedAndPlaying = false;

// Batches finalize events from the workers (1 for a quick-mix take, up to
// ~20 for a full-stems take: master + fx + reverb + delay + one per track)
// into a single user-visible toast. The debounce timer RESETS on each event,
// so any burst arriving within ~250ms of each other collapses to one toast —
// workers all finalize within tens of ms.
type FinalizedEvent = {
  label: string;
  path: string;
  duration_secs: number;
};
let pendingFinalized: FinalizedEvent[] = [];
let finalizeTimer: number | null = null;
// .mid files the last stems take wrote (at transport stop, ahead of the WAV
// tail) — folded into that take's toast.
let pendingMidiCount = 0;

// Tail-aware stop: after the user stops, the recording keeps running (the audio
// thread keeps pushing the live post-master bus while the producer is alive) so
// reverb / delay / FX tails ring out into the file. We just delay the stop
// command until the output goes quiet — watching the `audio:level` event (the
// post-master peak Rust emits at ~30Hz) — then finalize. Mirrors the web
// recorder's silence-detected tail. Caps at TAIL_MAX_MS so a self-sustaining
// delay/feedback drone can't record forever.
const TAIL_SILENCE_PEAK = 0.001; // ~-60 dBFS (matches recorder.ts)
const TAIL_SILENCE_MS = 500; // output must stay quiet this long to finalize
const TAIL_MAX_MS = 15000; // hard cap
// Resolver that ends the in-flight tail wait early (a fresh take supersedes it);
// null when no tail is pending.
let cancelTail: (() => void) | null = null;
// Bumped on every stop/start so a tail wait that's been superseded by a newer
// take knows to bail instead of finalizing the new recording.
let stopGeneration = 0;

function formatDuration(secs: number): string {
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function parentDir(path: string): string {
  const i = path.lastIndexOf('/');
  return i > 0 ? path.slice(0, i) : path;
}

function flushFinalizedToast(): void {
  // Loop-bounce takes toast from audio/loops.ts (different copy + rescan
  // side-effect) — exclude them from the generic recording toast.
  const takes = pendingFinalized.filter((t) => t.label !== 'loop');
  pendingFinalized = [];
  finalizeTimer = null;
  if (takes.length === 0) return;
  const first = takes[0];
  const duration = formatDuration(first.duration_secs);
  let text: string;
  if (takes.length === 1) {
    text = `recording saved · ${duration}`;
  } else {
    text = `saved ${takes.length} files · ${duration}`;
  }
  if (pendingMidiCount > 0) {
    text += ` · ${pendingMidiCount} midi`;
    pendingMidiCount = 0;
  }
  // Always reveal the parent dir — user prefers Finder to land on the
  // folder rather than launching the WAV (which would play in QuickLook
  // or open in the system default audio app).
  useSequencerStore.getState().pushToast({
    kind: 'success',
    text,
    revealPath: parentDir(first.path),
  });
}

function timestamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

async function resolveRecordingsDir(): Promise<string> {
  const configured = getConfiguredRecordingsDir();
  if (configured) return configured;
  // Fall back to the Rust-side default (~/Documents/newspeech-recordings).
  return await invoke<string>('get_recordings_dir');
}

function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? dir + name : dir + '/' + name;
}

// Absolute engine frame the next take should begin capturing at — the first
// musical downbeat, so the WAV opens on the grid with no leading dead-space.
// Set by `togglePlayback` (transport.ts) right before it flips `playing` true,
// read + cleared when the recorder actually starts. 0 = capture immediately.
let pendingStartFrame = 0;
export function setPendingRecordStartFrame(frame: number): void {
  pendingStartFrame = Math.max(0, Math.floor(frame));
}
// The same frame for the song export, which writes its own files.
export function peekPendingRecordStartFrame(): number {
  return pendingStartFrame;
}

async function start(): Promise<void> {
  // Consume the aligned start frame stashed by togglePlayback for this run.
  const startFrame = pendingStartFrame;
  pendingStartFrame = 0;
  // If a previous take is still ringing out its tail, supersede it and finalize
  // it now — the native recorder is single-take, so the old file must close
  // before we open a new one.
  if (cancelTail) {
    stopGeneration++;
    cancelTail();
    await finalizeRecording();
  }
  try {
    const dir = await resolveRecordingsDir();
    const ts = timestamp();
    const s = useSequencerStore.getState();
    // Lead every take with the tempo (e.g. `111bpm_<ts>`) so files sort by
    // session and the bpm reads at a glance. Quick-mix → `<prefix>.wav`;
    // stems → a `<prefix>/` subfolder of named WAVs.
    const prefix = `${s.bpm}bpm_${ts}`;
    if (s.multitrack) {
      // "multi" ON → the full stems suite in its own subfolder (master + fx +
      // reverb + delay + one WAV per track, ~20 files). Master is captured by
      // the stems take itself, so we do NOT also start the combined recorder.
      const stemDir = joinPath(dir, prefix);
      // Name each track stem by section + within-section index + instrument:
      // rhythm → `r01_kick`, melody → `m01_distant_pad`. Counters run in
      // track order (which is the rec_track slot order Rust assigns), so the
      // filename stays aligned to trackIds[i]. Slug = lowercase, non-alnum →
      // `_`; nameless/empty tracks fall back to just the `rNN`/`mNN` prefix.
      let rCount = 0;
      let mCount = 0;
      // Sample tracks also get a same-named .mid (midiCapture) so a part can
      // be revoiced on a synth — drums on GM channel 10.
      const sampleMidi = new Map<string, SampleTrackFile>();
      const trackPaths = s.tracks.map((t) => {
        const isRhythm = t.section === 'drum';
        const nn = String(isRhythm ? ++rCount : ++mCount).padStart(2, '0');
        const slug = sourceLabel(t.source)
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '');
        const base = `${isRhythm ? 'r' : 'm'}${nn}${slug ? `_${slug}` : ''}`;
        if (t.source.kind === 'voice') {
          sampleMidi.set(t.id, { base, channel: isRhythm ? 9 : 0 });
        }
        return joinPath(stemDir, `${base}.wav`);
      });
      // MIDI capture shares the stems' downbeat: tick 0 of every .mid is the
      // first frame of every WAV.
      beginMidiCapture(
        stemDir,
        startFrame > 0
          ? engineTimeToPerfMs(startFrame / engineSampleRate())
          : performance.now(),
        sampleMidi,
      );
      await startRecordingStems({
        stemDir,
        // Numeric-prefixed so the bus stems sort to the top of the folder,
        // above the r##/m## track stems.
        masterPath: joinPath(stemDir, '01_master.wav'),
        fxPath: joinPath(stemDir, '02_fx.wav'),
        reverbPath: joinPath(stemDir, '03_reverb.wav'),
        delayPath: joinPath(stemDir, '04_delay.wav'),
        trackIds: s.tracks.map((t) => t.id),
        trackPaths,
        startFrame,
      });
    } else {
      // "multi" OFF → a single combined "quick mix" WAV.
      await startRecordingCombined(joinPath(dir, `${prefix}.wav`), startFrame);
    }
  } catch (err) {
    console.warn('[nativeRecorder] start failed:', err);
    // Best-effort disarm so the UI doesn't sit in a stuck "armed" state.
    useSequencerStore.getState().setArmed(false);
  }
}

// Send the actual stop commands (drops the producers → workers drain + finalize).
// Idempotent on the Rust side, so a double-call (e.g. a superseded tail racing a
// fresh take) is harmless.
async function finalizeRecording(): Promise<void> {
  try {
    await stopRecordingCombined();
  } catch (err) {
    console.warn('[nativeRecorder] stop combined failed:', err);
  }
  try {
    await stopRecordingStems();
  } catch (err) {
    console.warn('[nativeRecorder] stop stems failed:', err);
  }
}

// Resolve once the post-master output has stayed below the silence floor for
// TAIL_SILENCE_MS, or TAIL_MAX_MS elapses, or a fresh take cancels it.
function waitForTail(): Promise<void> {
  return new Promise((resolve) => {
    let silenceStart: number | null = null;
    let unlisten: UnlistenFn | null = null;
    let capTimer: number | null = null;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (cancelTail === finish) cancelTail = null;
      if (unlisten) unlisten();
      if (capTimer !== null) window.clearTimeout(capTimer);
      resolve();
    };
    cancelTail = finish; // let a new take cut the wait short
    capTimer = window.setTimeout(finish, TAIL_MAX_MS);
    void listen<number>('audio:level', (ev) => {
      const now = performance.now();
      if (ev.payload < TAIL_SILENCE_PEAK) {
        if (silenceStart === null) silenceStart = now;
        else if (now - silenceStart >= TAIL_SILENCE_MS) finish();
      } else {
        silenceStart = null;
      }
    }).then((fn) => {
      if (finished) fn(); // already done before the listener attached
      else unlisten = fn;
    });
  });
}

async function stop(): Promise<void> {
  // Disarm immediately so the UI reflects "not recording" (one-arm-per-take);
  // the file keeps capturing the tail in the background until it goes quiet.
  useSequencerStore.getState().setArmed(false);
  const gen = ++stopGeneration;
  // MIDI has no tail — close it on the stop itself, so notes the stop
  // cancelled end here rather than after the reverb rings out.
  void endMidiCapture().then((n) => {
    pendingMidiCount = n;
  });
  await waitForTail();
  // A newer take superseded this stop while we waited — it owns finalize now.
  if (gen !== stopGeneration) return;
  await finalizeRecording();
}

export function subscribeNativeRecorder(): void {
  if (unsubscribe) return;
  // Seed last-state from current store so a hot-mount (HMR) doesn't
  // trigger a phantom start/stop.
  const s = useSequencerStore.getState();
  lastArmedAndPlaying = s.armed && s.playing;
  unsubscribe = useSequencerStore.subscribe((state) => {
    const armedAndPlaying = state.armed && state.playing;
    if (armedAndPlaying === lastArmedAndPlaying) return;
    lastArmedAndPlaying = armedAndPlaying;
    if (armedAndPlaying) void start();
    else void stop();
  });
  // Listen for finalize events from the worker threads; batch nearby
  // events (combined + rhythm + melody all finalize within tens of ms
  // of each other) into a single success toast.
  void listen<FinalizedEvent>('recorder:finalized', (ev) => {
    pendingFinalized.push(ev.payload);
    if (finalizeTimer !== null) window.clearTimeout(finalizeTimer);
    finalizeTimer = window.setTimeout(flushFinalizedToast, 250);
  }).then((fn) => {
    unlistenFinalized = fn;
  });
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
    if (unlistenFinalized) {
      unlistenFinalized();
      unlistenFinalized = null;
    }
    if (finalizeTimer !== null) {
      window.clearTimeout(finalizeTimer);
      finalizeTimer = null;
    }
    if (cancelTail) cancelTail();
    pendingFinalized = [];
    pendingMidiCount = 0;
    lastArmedAndPlaying = false;
  });
}
