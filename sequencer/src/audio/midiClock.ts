import { invoke, isTauri } from '@tauri-apps/api/core';
import { useSequencerStore } from '../state/store';
import { sendMIDIStart, sendMIDIStop, sendMIDISysex } from './midiOut';
import { SCALES } from './scale';

// MIDI clock-out: Sequence drives the rig clock. It emits the 24-PPQN pulse
// stream + Start/Stop to one or more configured output ports; everything
// downstream (Mutant Brain → Pam's New Workout → the rack, plus the Bitbox
// over its own analog clock patch) follows. A second destination — the
// Bluebox — rides the same Start so a pre-armed REC captures on the downbeat.
//
// This runs in BOTH sync modes. As clock master (internal) it's driven by local
// transport at the local tempo. As a follower (external) Sequence RELAYS: the
// same clock-out is driven by the external master's transport at the tracked
// tempo (regenerated clean off the native thread), so the rig stays in time with
// e.g. a Pro Tools session feeding Sequence. The relay never targets the
// clock-IN port (that would echo clock back to the master) — see clockDestPorts.
//
// Pulse emission is native-only: a dedicated Rust thread (see
// src-tauri/src/midi.rs) generates the 0xF8 stream off a monotonic timer; JS
// only sets tempo + start/stop. This is the real path for music work — the
// WebView's setTimeout is too jittery for a 24-PPQN stream and Pam's reads
// that jitter as an unstable tempo. The web build sends Start/Stop only, no
// pulse stream (the per-step web emit was removed with the web strip).

const TAURI = isTauri();

// Destinations for the clock stream. Following, the clock-IN port is excluded so
// a relay never feeds the master's own clock back to it. As master, every
// out-port gets it: the clock-in port stays saved after switching to master, and
// the Tracker is often both (it relays the rig's clock to Sequence, then follows
// Sequence when the rig is off).
function clockDestPorts(): string[] {
  const s = useSequencerStore.getState();
  if (s.syncSource !== 'external') return s.midiClockOutPorts;
  const inPort = s.midiClockInPort;
  return s.midiClockOutPorts.filter((p) => p !== inPort);
}

// Native only: spin up (or re-assert) the free-running pulse thread on the
// destination ports. The 0xF8 stream then flows CONTINUOUSLY, independent of
// transport — like a hardware modular master — so clocked rack gear keeps its
// time base even while the sequencer is stopped. Idempotent: a call with the
// same port set is a no-op on the running stream (no gap, no re-trigger).
// Internal master: driven by an App.tsx effect on the clock-out ports. Follow
// relay: driven by startFollowPlayback at the tracked tempo. No-op on web and
// when no clock-out port is set.
export function clockEngineStart(): Promise<void> {
  if (!TAURI) return Promise.resolve();
  const ports = clockDestPorts();
  if (!ports.length) return Promise.resolve();
  const bpm = useSequencerStore.getState().bpm;
  return invoke<void>('midi_clock_start', { portNames: ports, bpm }).catch((e) =>
    console.warn('[midiClock] engine start failed:', e),
  );
}

// Native only: tear down the pulse thread. `sendStop` (default) flushes a final
// MIDI Stop to the rig on the way out — for handing transport to an external
// master, clearing the clock-out target, or quitting. A normal transport stop
// does NOT call this (the stream stays alive); it uses clockTransportStop.
export function clockEngineStop(sendStop = true): void {
  if (!TAURI) return;
  void invoke('midi_clock_stop', { sendStop }).catch((e) =>
    console.warn('[midiClock] engine stop failed:', e),
  );
}

// Key out: the key Sequence plays in, to the clock's followers, so the Tracker's
// STEP mode (TELEX firmware) plays in it too. SysEx F0 7D 01 <root 0-11>
// <scale> F7: 7D is MIDI's non-commercial ID, so other gear ignores it; scale is
// the index in SCALES (the Tracker maps it to its own). Sent when the root or
// scale changes, when the clock-out ports come up and on every Start, so a
// Tracker that boots late catches up at the next play. Not repeated otherwise:
// a key set by hand on the Tracker stays until Sequence's next change or Start.
export function sendKey(): void {
  const ports = clockDestPorts();
  if (!ports.length) return;
  const s = useSequencerStore.getState();
  const root = ((Math.round(s.rootNote) % 12) + 12) % 12;
  const scale = SCALES.indexOf(s.scale);
  if (scale < 0) return;
  for (const port of ports) sendMIDISysex(port, [0xf0, 0x7d, 0x01, root, scale, 0xf7]);
}

// Play: announce Start to followers. Native rides 0xFA over the top of the
// free-running pulse stream (engine already running); web sends Start directly.
export function clockTransportStart(): void {
  const ports = clockDestPorts();
  if (!ports.length) return;
  if (TAURI) {
    // Ensure the free-running stream is up, THEN ride Start over it. Awaiting
    // the (idempotent) start guarantees the thread exists before the transport
    // byte lands — otherwise a first-play-after-config race drops the 0xFA.
    void clockEngineStart().then(() => {
      sendKey();
      return invoke('midi_clock_transport', { byte: 0xfa }).catch((e) =>
        console.warn('[midiClock] transport start failed:', e),
      );
    });
  } else {
    sendKey();
    for (const port of ports) sendMIDIStart(port);
  }
}

// Stop: announce Stop to followers. Native rides 0xFC over the top — the pulse
// stream KEEPS running so clocked gear holds its time base. Web sends Stop
// directly.
export function clockTransportStop(): void {
  if (TAURI) {
    void invoke('midi_clock_transport', { byte: 0xfc }).catch((e) =>
      console.warn('[midiClock] transport stop failed:', e),
    );
  } else {
    for (const port of clockDestPorts()) sendMIDIStop(port);
  }
}

// Push tempo changes to the running native clock thread. No-op on web and
// when no clock-out port is configured.
export function setClockBpm(bpm: number): void {
  if (!TAURI || !clockDestPorts().length) return;
  void invoke('midi_clock_set_bpm', { bpm }).catch(() => {});
}
