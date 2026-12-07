// External MIDI-clock follower (native Sequence app). When syncSource ===
// 'external', the chosen clock-in port's clock drives a tempo-tracking PLL: the
// 24-PPQN stream is smoothed into a BPM that feeds the existing lookahead
// scheduler (via the store), and transport (start/stop) is driven by the master.
// We never advance per-pulse — the scheduler keeps its own sample-accurate clock
// and we slave its *rate* (and later its phase).
//
// Tempo comes from the native `clock-tick` message (see src-tauri/src/midi.rs):
// Rust counts every 0xF8 and emits a throttled tick carrying the cumulative
// pulse COUNT + the hardware timestamp. Deriving BPM from (Δcount / Δmicros)
// is immune to dropped ticks — the count accounts for every elapsed pulse even
// if the IPC channel sheds some — and the hardware timestamp avoids WebView
// receipt jitter. This is native-only by design; the web build is not a target.

import { useSequencerStore } from '../state/store';
import { scheduler } from './scheduler';
import { engineNow } from './engineClock';
import { prepareForPlay, stopPlaybackLocal } from './transport';
import { clockEngineStop, clockTransportStart } from './midiClock';
import type { MidiMessage } from '../midi/midiIn';

// 24 PPQN: a quarter note = 24 clock pulses.
const PPQN = 24;
// EMA on the per-tick BPM estimate. Each tick already measures across several
// pulses, so a modest factor tracks tempo ramps within a beat while trimming
// jitter.
const ALPHA_BPM = 0.2;
// A tick gap longer than this (in microseconds of hardware time) means the
// master stopped between ticks — re-seed rather than read the silence as a slow
// tempo. 500 ms is well past the ~122 ms throttled tick spacing at 120 BPM.
const GAP_US = 500_000;
// Sanity window for a derived BPM before it's trusted — anything outside is
// garbage (counter glitch, first tick after a gap) and is dropped.
const BPM_MIN = 20;
const BPM_MAX = 400;
// Hysteresis deadband (BPM) around the last published integer. The display
// won't flip to an adjacent integer until the raw tracked tempo crosses this
// far past the current value — kills ±1 boundary flicker when the estimate sits
// near a .5 boundary, while real tempo moves (≥~1 BPM) still track.
const BPM_HYSTERESIS = 0.75;

let lastCount: number | null = null;
let lastMicros = 0;
let emaBpm: number | null = null;
let locked = false;
let lastPublishedBpm: number | null = null;
// Phase reference within the beat (0..PPQN-1), from the cumulative count.
// Zeroed on Start. Used by the phase-nudge step.
let pulseCounter = 0;
// Diagnostic: derived pulse rate (pulses/sec) from the last tick delta, so the
// UI can confirm the full ~49/s at 123 BPM is being counted even when ticks
// themselves arrive throttled at ~8/s. lastDCount/lastDMicros expose the raw
// last tick delta for debugging unit/drop issues.
let lastPulseRate = 0;
let lastDCount = 0;
let lastDMicros = 0;
// The bar grid: clock pulses since the master's last Start (Rust counts them,
// midi.rs since_start; null until a Start has been seen on this connection),
// and the engine time the latest tick arrived, so the next downbeat can be
// placed on the engine clock. A pending next-bar launch (Play while following).
const PULSES_PER_BAR = PPQN * 4;
let lastSinceStart: number | null = null;
let lastTickEngineS = 0;
let launchTimer: ReturnType<typeof setTimeout> | null = null;

const lockListeners = new Set<(locked: boolean) => void>();

export function onClockLockChange(cb: (locked: boolean) => void): () => void {
  lockListeners.add(cb);
  return () => {
    lockListeners.delete(cb);
  };
}

function setLocked(next: boolean): void {
  if (next === locked) return;
  locked = next;
  // Mirror to the store so the UI indicator is reactive + HMR-proof.
  useSequencerStore.getState().setClockFollowLocked(next);
  for (const cb of lockListeners) cb(locked);
}

export function isClockLocked(): boolean {
  return locked;
}

export function getFollowedBpm(): number | null {
  return locked ? lastPublishedBpm : null;
}

// Current pulse position within the beat (0..PPQN-1). No caller yet — this is
// the deliberate stub for the deferred phase-nudge step (align the scheduler
// grid to the master's beat); it also keeps the pulseCounter tracking live.
export function getClockPhase(): number {
  return pulseCounter;
}

// Derived pulse rate in pulses/sec (~49 at 123 BPM). Distinguishes a counting
// problem (rate wrong) from a tempo-math problem.
export function getClockPulseRate(): number {
  return Math.round(lastPulseRate);
}

// Raw last-tick delta, for diagnosing counter/timestamp issues.
export function getClockDebug(): { dCount: number; dMicros: number } {
  return { dCount: lastDCount, dMicros: lastDMicros };
}

export function resetTracker(): void {
  cancelLaunch();
  lastSinceStart = null;
  lastCount = null;
  lastMicros = 0;
  emaBpm = null;
  pulseCounter = 0;
  lastPublishedBpm = null;
  lastPulseRate = 0;
  setLocked(false);
}

function publishBpm(): void {
  if (emaBpm === null) return;
  // Deadband on the RAW estimate vs the last published integer (NOT on the
  // rounded value — rounding first lets a ±1 flip slip through every check).
  if (lastPublishedBpm !== null && Math.abs(emaBpm - lastPublishedBpm) < BPM_HYSTERESIS) {
    return;
  }
  const bpm = Math.round(emaBpm);
  if (bpm === lastPublishedBpm) return;
  lastPublishedBpm = bpm;
  // Route through the store so the existing bpm useEffect fans it out to the
  // scheduler and the BpmInput display stays live. The store clamps 40–240.
  useSequencerStore.getState().setBpm(bpm);
}

// Native clock tick: cumulative pulse count + hardware timestamp (microseconds).
export function feedClockTick(count: number, micros: number, sinceStart: number | null = null): void {
  lastSinceStart = sinceStart;
  lastTickEngineS = engineNow();
  if (lastCount === null) {
    lastCount = count;
    lastMicros = micros;
    return;
  }
  const dCount = count - lastCount;
  const dMicros = micros - lastMicros;
  // Counter restart / wrap, non-monotonic time, or a long silence → re-seed.
  if (dCount <= 0 || dMicros <= 0 || dMicros > GAP_US) {
    lastCount = count;
    lastMicros = micros;
    emaBpm = null;
    setLocked(false);
    return;
  }
  lastCount = count;
  lastMicros = micros;
  lastDCount = dCount;
  lastDMicros = dMicros;
  pulseCounter = count % PPQN;
  lastPulseRate = (dCount * 1_000_000) / dMicros;

  // pulses/µs = dCount/dMicros → quarter = PPQN pulses → bpm below.
  const bpm = (60_000_000 * dCount) / (PPQN * dMicros);
  if (bpm < BPM_MIN || bpm > BPM_MAX) return;
  emaBpm = emaBpm === null ? bpm : emaBpm + ALPHA_BPM * (bpm - emaBpm);
  if (!locked) setLocked(true);
  publishBpm();
}

// Anchor the downbeat just ahead of now (no count-in — the master defines the
// downbeat). The phase nudge (later step) trims ongoing alignment.
const START_LOOKAHEAD_S = 0.015;

async function startFollowPlayback(at?: number): Promise<void> {
  await prepareForPlay();
  const startAt = at !== undefined && at > engineNow() ? at : engineNow() + START_LOOKAHEAD_S;
  scheduler.start(startAt);
  pulseCounter = 0;
  useSequencerStore.getState().setPlaying(true);
  // Relay: spin up the pulse thread (clockTransportStart ensures it) and
  // re-broadcast clock + Start to the rig (Mutant Brain, Bluebox, …) at the
  // tracked tempo so the whole rig follows the external master through us.
  // clockDestPorts() excludes the clock-in port, so this never echoes back to
  // the master. setClockBpm (App.tsx bpm effect) keeps the relay tempo
  // tracking. Unlike the internal master, the relay stream is bracketed by the
  // master's transport (torn down on Stop) — the master itself stops sending
  // clock when it stops. A next-bar launch sends the relay's Start on that bar,
  // not now, so what follows Sequence (the KeyStep) comes in with it.
  const relayMs = (startAt - engineNow()) * 1000;
  if (relayMs > 5) setTimeout(clockTransportStart, relayMs);
  else clockTransportStart();
}

// 0xFA Start: launch from the top on the master's downbeat. Redundant Starts
// while already playing are ignored (some masters re-emit Start periodically),
// so they don't stutter the sequence.
export function feedTransportStart(): void {
  pulseCounter = 0;
  cancelLaunch();  // (the master's Start starts it anyway, from the top)
  if (useSequencerStore.getState().playing) return;
  void startFollowPlayback();
}

export function feedTransportContinue(): void {
  // v1: treat Continue as Start-from-top (no Song Position chase).
  feedTransportStart();
}

// 0xFC Stop: halt playback and tear down the relay (final Stop to the rig).
export function feedTransportStop(): void {
  cancelLaunch();
  if (!useSequencerStore.getState().playing) return;
  stopPlaybackLocal();
  clockEngineStop(true);
}

// --- Play while following: start on the master's next bar -------------------
//
// The master (Ableton) runs the whole set; Sequence joins and leaves on its own
// Play button instead of the master's transport. The bar grid is counted from
// the master's last Start (since_start), 4/4: the next downbeat is the next
// pulse whose index since Start is a multiple of 96. Its time is extrapolated
// from the latest tick (every 6 pulses) at the tracked tempo.

// Engine time (s) of the master's next downbeat at least `leadS` from now, or
// null when there's no grid: no clock locked, or no Start seen (Sequence came
// up after the master started).
export function nextBarTime(leadS = 0.06): number | null {
  if (!locked || lastSinceStart === null || emaBpm === null) return null;
  const pulseS = 60 / (emaBpm * PPQN);
  const n = lastSinceStart;  // pulses since Start so far: the last one's index is n - 1, at the tick
  const k = Math.ceil(n / PULSES_PER_BAR) * PULSES_PER_BAR;  // the next downbeat's index
  let t = lastTickEngineS + (k - n + 1) * pulseS;
  const barS = PULSES_PER_BAR * pulseS;
  while (t < engineNow() + leadS) t += barS;
  return t;
}

function cancelLaunch(): void {
  if (launchTimer !== null) {
    clearTimeout(launchTimer);
    launchTimer = null;
  }
  if (useSequencerStore.getState().clockFollowLaunchPending) {
    useSequencerStore.getState().setClockFollowLaunchPending(false);
  }
}

// Play while following. Playing: stop now (and the relay, so what follows
// Sequence stops with it). Waiting for the bar: cancel. Stopped: start on the
// master's next bar; with a clock but no Start seen, at once (the bar is
// unknown); with no clock, nothing (the master isn't running).
export function followPlayToggle(): void {
  const s = useSequencerStore.getState();
  if (s.playing) {
    stopPlaybackLocal();
    clockEngineStop(true);
    return;
  }
  if (launchTimer !== null) {
    cancelLaunch();
    return;
  }
  if (!locked) return;
  const t = nextBarTime();
  if (t === null) {
    void startFollowPlayback();
    return;
  }
  void prepareForPlay();  // (warm now, so the bar isn't late)
  s.setClockFollowLaunchPending(true);
  // Wake a little before the bar, re-place it from the freshest tick, and hand
  // the scheduler its exact time (setTimeout's jitter doesn't reach the audio).
  const wakeMs = Math.max(0, (t - 0.12 - engineNow()) * 1000);
  launchTimer = setTimeout(() => {
    launchTimer = null;
    useSequencerStore.getState().setClockFollowLaunchPending(false);
    const at = nextBarTime(0.02) ?? t;
    void startFollowPlayback(Math.abs(at - t) < 0.25 ? at : t);
  }, wakeMs);
}

function followGate(port: string): boolean {
  const s = useSequencerStore.getState();
  if (s.syncSource !== 'external') return false;
  if (!s.midiClockInPort) return false; // no port chosen → nothing drives sync
  if (port !== s.midiClockInPort) return false;
  return true;
}

// Native tempo path: throttled, counter-tagged clock ticks from Rust.
export function handleClockTick(msg: Extract<MidiMessage, { msg: 'clock-tick' }>): void {
  if (!followGate(msg.port)) return;
  feedClockTick(msg.count, msg.micros, msg.sinceStart);
}

// Transport path: start/stop/continue arrive as raw realtime bytes on the
// message channel (rare, never throttled). 0xF8 is intercepted in Rust and
// never reaches here.
//
// With clockFollowTransport off (tempo only) the master's Start/Stop don't
// touch Sequence's transport: you start it with Play, which lands on the
// master's next bar (followPlayToggle), and it keeps running if the master
// stops. The bar grid is unaffected — Rust still counts it from the master's
// Start (since_start) — so only the beat phase is reset here.
export function handleClockRealtime(msg: Extract<MidiMessage, { msg: 'realtime' }>): void {
  if (!followGate(msg.port)) return;
  if (!useSequencerStore.getState().clockFollowTransport) {
    if (msg.status === 0xfa || msg.status === 0xfb) pulseCounter = 0;
    return;
  }
  switch (msg.status) {
    case 0xfa:
      feedTransportStart();
      break;
    case 0xfb:
      feedTransportContinue();
      break;
    case 0xfc:
      feedTransportStop();
      break;
  }
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    cancelLaunch();
    lockListeners.clear();
    resetTracker();
  });
}
