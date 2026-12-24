// Native MIDI I/O via midir (CoreMIDI on macOS, ALSA/Jack on Linux, WinMM
// on Windows). The JS side branches on isTauri() and routes through these
// commands instead of navigator.requestMIDIAccess — WKWebView ships without
// Web MIDI exposed, so the in-Tauri webview can't use the browser API.
//
// Surface mirrors the Web MIDI shape so the existing midiIn / midiOut
// modules can swap implementations behind their stable exports.

use midir::{Ignore, MidiInput, MidiInputConnection, MidiOutput, MidiOutputConnection};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

const CLIENT_NAME: &str = "Sequence";

// macOS CoreMIDI hands back byte-identical display names when two of the same
// device are connected (e.g. two Launchpad X units both report "Launchpad X
// LPX MIDI Out"). midir's port_name() is our only stable handle — it doesn't
// expose the CoreMIDI UID — so without disambiguation every find()-by-name
// resolves to the FIRST matching endpoint and the second device is
// unreachable. We append " #2", " #3", … to duplicates, in enumeration order,
// so each physical endpoint gets a unique key. The numbering is deterministic
// for a given port ordering, so list/subscribe/send all agree as long as they
// dedup the same ordered Vec — which they do, since midir returns ports in a
// consistent order within a process.
fn dedup_names(names: Vec<String>) -> Vec<String> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    names
        .into_iter()
        .map(|n| {
            let c = counts.entry(n.clone()).or_insert(0);
            *c += 1;
            if *c == 1 {
                n
            } else {
                format!("{n} #{c}")
            }
        })
        .collect()
}

// Resolve a (possibly deduped) input port name back to its midir port handle.
// Rebuilds the same deduped name list over the current port ordering and
// matches by exact name, so a "Foo #2" target lands on the second "Foo".
fn resolve_input_port(m_in: &MidiInput, target: &str) -> Option<midir::MidiInputPort> {
    let ports = m_in.ports();
    let raw: Vec<String> = ports
        .iter()
        .map(|p| m_in.port_name(p).unwrap_or_default())
        .collect();
    dedup_names(raw)
        .iter()
        .position(|n| n == target)
        .map(|i| ports[i].clone())
}

fn resolve_output_port(m_out: &MidiOutput, target: &str) -> Option<midir::MidiOutputPort> {
    let ports = m_out.ports();
    let raw: Vec<String> = ports
        .iter()
        .map(|p| m_out.port_name(p).unwrap_or_default())
        .collect();
    dedup_names(raw)
        .iter()
        .position(|n| n == target)
        .map(|i| ports[i].clone())
}

#[derive(Default)]
pub struct MidiRegistry {
    pub inputs: Mutex<HashMap<String, MidiInputConnection<()>>>,
    pub outputs: Mutex<HashMap<String, MidiOutputConnection>>,
    // Channels (one bit each) whose sustain pedal (CC 64) we last sent down, per
    // output port, so a panic or quit can lift it: many synths keep pedalled
    // notes ringing through All Notes Off.
    pub pedals: Mutex<HashMap<String, u16>>,
    // MIDI thru (see the section below): shared with every input callback.
    pub thru: Arc<Mutex<Thru>>,
}

#[derive(Serialize)]
pub struct MidiPorts {
    pub inputs: Vec<String>,
    pub outputs: Vec<String>,
}

#[derive(Serialize, Clone)]
pub struct MidiMessageEvent {
    pub port: String,
    pub bytes: Vec<u8>,
}

// MIDI clock (0xF8) arrives at ~48/sec per port. Emitting each pulse as its own
// `midi://message` event saturates the Tauri IPC channel and roughly half are
// dropped under main-thread load — fatal for tempo timing. Instead we count
// pulses on the Rust side and emit a throttled `midi://clock` tick carrying the
// cumulative count + the hardware timestamp. The JS follower derives tempo from
// (Δcount / Δtime), so dropped ticks don't corrupt the estimate (the count
// accounts for every pulse that elapsed), and the hardware timestamp avoids
// WebView receipt jitter. Transport bytes (start/stop/continue) are rare and
// still flow through `midi://message`.
#[derive(Serialize, Clone)]
pub struct ClockTickEvent {
    pub port: String,
    pub count: u64,
    // Clock pulses since the master's last Start (0xFA), or None before one is
    // seen on this connection. The bar grid: the pulse after a Start is beat 1,
    // so the downbeats are the pulses whose 0-based index since Start is a
    // multiple of 96 (4/4). Continue and Stop keep it (Continue resumes).
    pub since_start: Option<u64>,
    // Hardware timestamp in microseconds (midir's callback timestamp). Only
    // deltas are meaningful — the epoch is platform-dependent.
    pub micros: u64,
}

// Emit one tick per N pulses (N=6 → ~8/sec at 120 BPM): low enough that IPC
// never sheds it, dense enough to lock within a beat. 6 divides 24 (PPQN) so
// ticks land on clean 16th-note boundaries.
const CLOCK_EMIT_EVERY: u64 = 6;

#[tauri::command]
pub fn midi_list_ports() -> Result<MidiPorts, String> {
    let m_in = MidiInput::new(CLIENT_NAME).map_err(|e| format!("MidiInput::new: {e}"))?;
    let in_ports = m_in.ports();
    // unwrap_or_default (not filter_map) keeps the Vec index-aligned with
    // ports() so resolve_input_port's dedup reproduces the same numbering.
    let inputs = dedup_names(
        in_ports
            .iter()
            .map(|p| m_in.port_name(p).unwrap_or_default())
            .collect(),
    );

    let m_out = MidiOutput::new(CLIENT_NAME).map_err(|e| format!("MidiOutput::new: {e}"))?;
    let out_ports = m_out.ports();
    let outputs = dedup_names(
        out_ports
            .iter()
            .map(|p| m_out.port_name(p).unwrap_or_default())
            .collect(),
    );
    Ok(MidiPorts { inputs, outputs })
}

#[tauri::command]
pub fn midi_subscribe_input(
    app: AppHandle,
    state: State<MidiRegistry>,
    port_name: String,
) -> Result<(), String> {
    {
        let inputs = state.inputs.lock().map_err(|e| format!("lock: {e}"))?;
        if inputs.contains_key(&port_name) {
            return Ok(());
        }
    }
    let mut m_in =
        MidiInput::new(CLIENT_NAME).map_err(|e| format!("MidiInput::new: {e}"))?;
    // Allow SysEx through (Launchpad X may respond to layout/state queries via
    // SysEx) and timing clock through (external-clock follow — clockFollow.ts
    // reads 0xF8/0xFA/0xFB/0xFC). Still drop active-sense — pure noise for us.
    m_in.ignore(Ignore::ActiveSense);
    let port = resolve_input_port(&m_in, &port_name)
        .ok_or_else(|| format!("input port not found: {port_name}"))?;
    let cb_port = port_name.clone();
    let thru = state.thru.clone();
    // This port's thru parser (running status, SysEx), owned by the callback.
    let mut parser = ThruParser::default();
    // Per-connection clock-pulse counter — the connect callback is FnMut, so it
    // owns this across invocations without any shared state. Survives dropped
    // IPC ticks because JS reads cumulative count deltas, not per-tick presence.
    let mut clock_count: u64 = 0;
    let mut since_start: Option<u64> = None;
    // Stamp ticks from a Rust-owned monotonic clock, not midir's callback
    // timestamp: that timestamp's units are platform-dependent (raw mach ticks
    // on Apple Silicon, not microseconds), which corrupts the JS tempo math.
    // Instant elapsed is unambiguous microseconds.
    let clock_start = Instant::now();
    let conn = m_in
        .connect(
            &port,
            "Sequence input",
            move |_ts, msg, _| {
                // CoreMIDI packs several MIDI messages into one packet and
                // midir hands the whole buffer here, so a single callback can
                // carry MANY 0xF8 clock bytes (and clock can be interleaved
                // inside other messages). Count every clock byte — not just
                // single-byte packets — or most pulses go missing at speed.
                // In byte order, so a Start inside the buffer splits its pulses
                // into before (the old count) and after (the new bar grid).
                let mut clock_pulses: u64 = 0;
                for &b in msg {
                    if b == 0xF8 {
                        clock_pulses += 1;
                        since_start = since_start.map(|n| n + 1);
                    } else if b == 0xFA {
                        since_start = Some(0);
                    }
                }
                if clock_pulses > 0 {
                    let prev = clock_count;
                    clock_count = clock_count.wrapping_add(clock_pulses);
                    // Emit once if this buffer crossed a throttle boundary, so
                    // the tick rate stays ~CLOCK_EMIT_EVERY-spaced regardless of
                    // how the pulses clump per packet.
                    if clock_count / CLOCK_EMIT_EVERY != prev / CLOCK_EMIT_EVERY {
                        let _ = app.emit(
                            "midi://clock",
                            ClockTickEvent {
                                port: cb_port.clone(),
                                count: clock_count,
                                since_start,
                                micros: clock_start.elapsed().as_micros() as u64,
                            },
                        );
                    }
                }
                // The thru input: its channel messages go straight out the thru
                // output and NOT to Sequence (its CC map and keyboard), so a
                // sequencer playing the rack through us can't also move our
                // knobs. Its realtime bytes still reach Sequence for clock follow.
                let mut thru_port = false;
                if let Ok(mut t) = thru.lock() {
                    if t.from.as_deref() == Some(cb_port.as_str()) {
                        thru_port = true;
                        for &b in msg {
                            if let Some((m, n)) = parser.feed(b) {
                                t.send(&m[..n]);
                            }
                        }
                    }
                }
                // Forward the non-clock remainder (stripping 0xF8 is correct —
                // realtime bytes may interrupt a running message). Skip the emit
                // entirely when the buffer was clock-only.
                let rest: Vec<u8> = if thru_port {
                    msg.iter().copied().filter(|&b| b > 0xF8).collect()
                } else {
                    msg.iter().copied().filter(|&b| b != 0xF8).collect()
                };
                // Pitch bend and pressure are used nowhere in Sequence. Drop them
                // here: a noisy wheel sends hundreds a second, and each one would
                // be a trip through the WebView that delays the notes behind it.
                if !rest.is_empty() && !is_bend_or_pressure(&rest) {
                    let _ = app.emit(
                        "midi://message",
                        MidiMessageEvent {
                            port: cb_port.clone(),
                            bytes: rest,
                        },
                    );
                }
            },
            (),
        )
        .map_err(|e| format!("connect: {e}"))?;
    state
        .inputs
        .lock()
        .map_err(|e| format!("lock: {e}"))?
        .insert(port_name, conn);
    Ok(())
}

#[tauri::command]
pub fn midi_unsubscribe_all_inputs(state: State<MidiRegistry>) -> Result<(), String> {
    let mut inputs = state.inputs.lock().map_err(|e| format!("lock: {e}"))?;
    inputs.clear();
    Ok(())
}

#[tauri::command]
pub fn midi_unsubscribe_input(
    state: State<MidiRegistry>,
    port_name: String,
) -> Result<(), String> {
    // Drop a single cached input connection. Called by the JS-side port poll
    // when a previously-subscribed port disappears from the system list —
    // without this, `midi_subscribe_input`'s `contains_key` early-return
    // would block re-subscription on replug.
    let mut inputs = state.inputs.lock().map_err(|e| format!("lock: {e}"))?;
    inputs.remove(&port_name);
    Ok(())
}

#[tauri::command]
pub fn midi_send(
    state: State<MidiRegistry>,
    port_name: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    let mut outputs = state.outputs.lock().map_err(|e| format!("lock: {e}"))?;
    if !outputs.contains_key(&port_name) {
        let m_out =
            MidiOutput::new(CLIENT_NAME).map_err(|e| format!("MidiOutput::new: {e}"))?;
        let port = resolve_output_port(&m_out, &port_name)
            .ok_or_else(|| format!("output port not found: {port_name}"))?;
        let conn = m_out
            .connect(&port, "Sequence output")
            .map_err(|e| format!("connect: {e}"))?;
        outputs.insert(port_name.clone(), conn);
    }
    let conn = outputs.get_mut(&port_name).unwrap();
    if let Err(e) = conn.send(&bytes) {
        // Drop cached connection on send failure so the next call reopens.
        outputs.remove(&port_name);
        return Err(format!("send: {e}"));
    }
    if let Ok(mut pedals) = state.pedals.lock() {
        track_pedal(pedals.entry(port_name).or_default(), &bytes);
    }
    Ok(())
}

/// midir hands over one message at a time, so the first byte names it.
fn is_bend_or_pressure(msg: &[u8]) -> bool {
    matches!(msg.first().map(|b| b & 0xF0), Some(0xA0 | 0xD0 | 0xE0))
}

fn track_pedal(down: &mut u16, msg: &[u8]) {
    if let [status, 64, value] = *msg {
        if status & 0xF0 == 0xB0 {
            let bit = 1u16 << (status & 0x0F);
            if value > 0 {
                *down |= bit;
            } else {
                *down &= !bit;
            }
        }
    }
}

// Send All Notes Off (CC 123) on all 16 channels to every open output. Best-
// effort + infallible so it can run both from the `midi_panic` command (panic
// button / transport stop) and from the app-quit hook in lib.rs, which flushes
// this before CoreMIDI tears down so notes left on external gear don't hang.
pub fn panic_all(registry: &MidiRegistry) {
    // Notes held through the thru get their note-offs too.
    if let Ok(mut t) = registry.thru.lock() {
        t.release_held();
    }
    let Ok(mut outputs) = registry.outputs.lock() else {
        return;
    };
    let mut pedals = registry
        .pedals
        .lock()
        .map(|mut p| std::mem::take(&mut *p))
        .unwrap_or_default();
    for (name, conn) in outputs.iter_mut() {
        let down = pedals.remove(name).unwrap_or(0);
        for ch in 0u8..16 {
            if down & (1 << ch) != 0 {
                let _ = conn.send(&[0xB0 | ch, 64, 0]); // pedal up
            }
            let _ = conn.send(&[0xB0 | ch, 123, 0]); // All Notes Off
        }
    }
}

#[tauri::command]
pub fn midi_panic(state: State<MidiRegistry>) -> Result<(), String> {
    panic_all(state.inner());
    Ok(())
}

// ---------------------------------------------------------------------------
// MIDI clock master
//
// Sequence is the rig clock master. The clock pulse stream (24 PPQN) lives on
// a dedicated native thread rather than being scheduled from JS, because the
// WebView's setTimeout is far too coarse/jittery for a 24-PPQN stream — Pam's
// New Workout (and any PLL) reads that jitter as an unstable tempo. The thread
// owns its OWN output connection to the target port (independent of the
// per-note connections in MidiRegistry — CoreMIDI allows multiple senders to
// one destination), so note traffic and clock never contend.
//
// JS only sets tempo + start/stop; the thread does the timing, anchoring each
// tick to a monotonic Instant and busy-spinning the final stretch so spacing
// stays sub-millisecond regardless of event-loop load.

const PPQN: f64 = 24.0;

pub struct ClockState {
    running: Arc<AtomicBool>,
    // bpm × 1000, so tempo updates are a lock-free atomic store the thread
    // re-reads every tick (mid-stream tempo changes apply going forward).
    bpm_milli: Arc<AtomicU32>,
    handle: Mutex<Option<JoinHandle<()>>>,
    // Realtime transport bytes (0xFA Start / 0xFC Stop) queued from JS to be
    // flushed by the clock thread to every destination, interleaved with the
    // free-running pulse stream. The pulse stream itself never stops on
    // transport stop — like a hardware modular master, clock keeps flowing so
    // clocked rack gear holds its time base; only Start/Stop ride over the top.
    transport: Arc<Mutex<Vec<u8>>>,
    // Ports the running thread is bound to, so a start with an unchanged port
    // set is a no-op (idempotent) rather than tearing down + rebuilding the
    // stream (which would gap the clock and re-trigger followers).
    ports: Mutex<Vec<String>>,
}

impl Default for ClockState {
    fn default() -> Self {
        Self {
            running: Arc::new(AtomicBool::new(false)),
            bpm_milli: Arc::new(AtomicU32::new(120_000)),
            handle: Mutex::new(None),
            transport: Arc::new(Mutex::new(Vec::new())),
            ports: Mutex::new(Vec::new()),
        }
    }
}

fn pulse_interval(bpm_milli: u32) -> Duration {
    let bpm = (bpm_milli as f64 / 1000.0).max(1.0);
    Duration::from_secs_f64(60.0 / bpm / PPQN)
}

// Wait until `target`: sleep most of the way (cheap), then busy-spin the last
// ~1ms (tight). The spin burns a sliver of one core per pulse but keeps the
// pulse landing within tens of microseconds of its target — which is the whole
// point of moving the clock off the JS timer.
fn precise_wait_until(target: Instant) {
    loop {
        let now = Instant::now();
        if now >= target {
            return;
        }
        let remaining = target - now;
        if remaining > Duration::from_micros(1500) {
            thread::sleep(remaining - Duration::from_micros(1000));
        } else {
            std::hint::spin_loop();
        }
    }
}

// Tear down a running clock thread and join it. With `send_stop`, a final 0xFC
// is queued first so the thread flushes a Stop to the rig on its way out (used
// when handing transport to an external master, clearing the clock-out target,
// or quitting). A plain teardown is silent — the normal transport stop keeps
// the thread alive and rides 0xFC over the top via `midi_clock_transport`.
// Shared by the stop command and the app-quit hook; safe when nothing runs.
pub fn clock_stop_blocking(clock: &ClockState, send_stop: bool) {
    if send_stop {
        if let Ok(mut q) = clock.transport.lock() {
            q.push(0xFC);
        }
    }
    clock.running.store(false, Ordering::Relaxed);
    if let Ok(mut h) = clock.handle.lock() {
        if let Some(handle) = h.take() {
            let _ = handle.join();
        }
    }
    if let Ok(mut p) = clock.ports.lock() {
        p.clear();
    }
}

#[tauri::command]
pub fn midi_clock_start(
    clock: State<ClockState>,
    port_names: Vec<String>,
    bpm: f64,
) -> Result<(), String> {
    clock
        .bpm_milli
        .store((bpm.max(1.0) * 1000.0) as u32, Ordering::Relaxed);
    // Idempotent: a start on the same port set leaves the running stream
    // untouched (just the tempo above), so re-configuring or re-asserting the
    // clock-out target never gaps the pulse stream. Only a changed port set
    // tears down + rebuilds (silently — the next Start rides over via transport).
    if clock.running.load(Ordering::Relaxed) {
        if clock
            .ports
            .lock()
            .map(|p| *p == port_names)
            .unwrap_or(false)
        {
            return Ok(());
        }
        clock_stop_blocking(clock.inner(), false);
    }

    let running = clock.running.clone();
    let bpm_milli = clock.bpm_milli.clone();
    let transport = clock.transport.clone();
    // Fresh stream starts with an empty transport queue (drop any stale bytes
    // left from a prior teardown that never flushed).
    if let Ok(mut q) = transport.lock() {
        q.clear();
    }
    running.store(true, Ordering::Relaxed);

    let ports_rec = port_names.clone();
    let handle = thread::Builder::new()
        .name("midi-clock".into())
        .spawn(move || {
            // One connection per destination — the same pulse stream is
            // broadcast to all (e.g. Mutant Brain + Bluebox). midir's connect()
            // consumes the MidiOutput, so each port needs its own MidiOutput.
            let mut conns = Vec::new();
            for name in &port_names {
                let Ok(m_out) = MidiOutput::new(CLIENT_NAME) else {
                    continue;
                };
                let Some(port) = resolve_output_port(&m_out, name) else {
                    continue;
                };
                if let Ok(c) = m_out.connect(&port, "Sequence clock") {
                    conns.push(c);
                }
            }
            // No destination resolved (all unplugged / busy) — nothing to drive.
            if conns.is_empty() {
                running.store(false, Ordering::Relaxed);
                return;
            }
            // Free-running: the 0xF8 stream flows continuously from here,
            // independent of transport. Start/Stop (0xFA/0xFC) arrive via the
            // transport queue and are flushed interleaved with the pulses, so
            // clocked gear downstream keeps its time base across transport stops.
            let mut next = Instant::now() + pulse_interval(bpm_milli.load(Ordering::Relaxed));
            while running.load(Ordering::Relaxed) {
                precise_wait_until(next);
                if !running.load(Ordering::Relaxed) {
                    break;
                }
                for c in &mut conns {
                    let _ = c.send(&[0xF8]);
                }
                // Flush any queued transport bytes right after the pulse so
                // Start/Stop land within one pulse of being requested.
                let pending: Vec<u8> = transport
                    .lock()
                    .map(|mut q| q.drain(..).collect())
                    .unwrap_or_default();
                for b in pending {
                    for c in &mut conns {
                        let _ = c.send(&[b]);
                    }
                }
                let iv = pulse_interval(bpm_milli.load(Ordering::Relaxed));
                next += iv;
                // If we fell behind (system stall / huge tempo drop), resync to
                // now rather than firing a burst to "catch up".
                let now = Instant::now();
                if next < now {
                    next = now + iv;
                }
            }
            // Final flush: send any transport byte queued at teardown (e.g. the
            // Stop from clock_stop_blocking(send_stop=true)) before the
            // connections drop, so the rig gets a clean Stop on its way out.
            let pending: Vec<u8> = transport
                .lock()
                .map(|mut q| q.drain(..).collect())
                .unwrap_or_default();
            for b in pending {
                for c in &mut conns {
                    let _ = c.send(&[b]);
                }
            }
        })
        .map_err(|e| format!("clock thread spawn: {e}"))?;

    if let Ok(mut h) = clock.handle.lock() {
        *h = Some(handle);
    }
    if let Ok(mut p) = clock.ports.lock() {
        *p = ports_rec;
    }
    Ok(())
}

#[tauri::command]
pub fn midi_clock_set_bpm(clock: State<ClockState>, bpm: f64) -> Result<(), String> {
    clock
        .bpm_milli
        .store((bpm.max(1.0) * 1000.0) as u32, Ordering::Relaxed);
    Ok(())
}

// Queue a realtime transport byte (0xFA Start / 0xFC Stop) for the running
// clock thread to flush over the top of the pulse stream. No-op (byte dropped)
// if no thread is running — there's no stream to ride over.
#[tauri::command]
pub fn midi_clock_transport(clock: State<ClockState>, byte: u8) -> Result<(), String> {
    if !clock.running.load(Ordering::Relaxed) {
        return Ok(());
    }
    if let Ok(mut q) = clock.transport.lock() {
        q.push(byte);
    }
    Ok(())
}

#[tauri::command]
pub fn midi_clock_stop(clock: State<ClockState>, send_stop: bool) -> Result<(), String> {
    clock_stop_blocking(clock.inner(), send_stop);
    Ok(())
}

// ---------------------------------------------------------------------------
// MIDI thru
//
// One input port played straight out one output port, merged there with
// Sequence's own notes (CoreMIDI takes several senders on one destination).
// Use: another computer (Ableton over a network MIDI session) plays the rack
// through Sequence's port to it, with no MIDI cables or merge box. It runs in
// the input callback, so a note goes out the moment it arrives, without a trip
// through the WebView.
//
// Channel messages only (notes, CC, pitch bend, program, aftertouch). Clock
// and transport are not passed: Sequence's clock owns them (as follower it
// relays the master's tempo and Start/Stop to the clock-out ports), so the bus
// never carries two clocks. SysEx and system common are dropped.

/// Splits a MIDI byte stream into channel messages, with running status, across
/// buffers. Realtime bytes are skipped wherever they fall; SysEx and system
/// common (with their data) are dropped, and cancel running status.
#[derive(Default)]
pub struct ThruParser {
    status: u8,
    data: [u8; 2],
    have: u8,
    sysex: bool,
}

impl ThruParser {
    /// One byte in; a complete channel message (bytes, length 2 or 3) out when
    /// this byte ends one.
    pub fn feed(&mut self, b: u8) -> Option<([u8; 3], usize)> {
        if b >= 0xF8 {
            return None;
        }
        if b >= 0x80 {
            self.have = 0;
            self.sysex = b == 0xF0;
            self.status = if b < 0xF0 { b } else { 0 };
            return None;
        }
        if self.sysex || self.status == 0 {
            return None;
        }
        self.data[self.have as usize] = b;
        self.have += 1;
        let need = if matches!(self.status & 0xF0, 0xC0 | 0xD0) { 1 } else { 2 };
        if self.have < need {
            return None;
        }
        self.have = 0;
        Some(([self.status, self.data[0], self.data[1]], need as usize + 1))
    }
}

/// The notes sounding through the thru, so a change of route, a panic or quit
/// can end them (a note-off for each, not CC 123, which some gear ignores).
#[derive(Default)]
pub struct HeldNotes([u128; 16]);

impl HeldNotes {
    pub fn track(&mut self, m: &[u8]) {
        if m.len() < 3 {
            return;
        }
        let (kind, ch, note) = (m[0] & 0xF0, (m[0] & 0x0F) as usize, m[1] & 0x7F);
        if kind == 0x90 && m[2] > 0 {
            self.0[ch] |= 1u128 << note;
        } else if kind == 0x80 || kind == 0x90 {
            self.0[ch] &= !(1u128 << note);
        }
    }

    /// A note-off for every held note, and none held after.
    pub fn drain(&mut self) -> Vec<[u8; 3]> {
        let mut offs = Vec::new();
        for (ch, bits) in self.0.iter_mut().enumerate() {
            while *bits != 0 {
                let note = bits.trailing_zeros() as u8;
                offs.push([0x80 | ch as u8, note, 0]);
                *bits &= *bits - 1;
            }
        }
        offs
    }
}

#[derive(Default)]
pub struct Thru {
    from: Option<String>,
    to: Option<String>,
    conn: Option<MidiOutputConnection>,
    held: HeldNotes,
}

impl Thru {
    fn send(&mut self, m: &[u8]) {
        let Some(conn) = self.conn.as_mut() else {
            return;
        };
        if conn.send(m).is_err() {
            // The port went away: midi_set_thru reopens it when it's back.
            self.conn = None;
            return;
        }
        self.held.track(m);
    }

    fn release_held(&mut self) {
        let offs = self.held.drain();
        if let Some(conn) = self.conn.as_mut() {
            for m in offs {
                let _ = conn.send(&m);
            }
        }
    }
}

/// Set the thru route (either side None = off). Idempotent: the same route with
/// its port open is a no-op, so JS re-asserts it on every port-list change to
/// reopen a port that came back. A changed route ends the old route's notes
/// first. Returns whether the output is open.
#[tauri::command]
pub fn midi_set_thru(
    state: State<MidiRegistry>,
    from: Option<String>,
    to: Option<String>,
) -> Result<bool, String> {
    let from = from.filter(|s| !s.is_empty());
    let to = to.filter(|s| !s.is_empty());
    let mut t = state.thru.lock().map_err(|e| format!("lock: {e}"))?;
    let same = t.from == from && t.to == to;
    if same && (t.conn.is_some() || from.is_none() || to.is_none()) {
        return Ok(t.conn.is_some());
    }
    if !same {
        t.release_held();
        t.conn = None;
    }
    t.from = from;
    t.to = to.clone();
    if let (Some(_), Some(name)) = (&t.from, &to) {
        let m_out = MidiOutput::new(CLIENT_NAME).map_err(|e| format!("MidiOutput::new: {e}"))?;
        if let Some(port) = resolve_output_port(&m_out, name) {
            t.conn = m_out.connect(&port, "Sequence thru").ok();
        }
    }
    Ok(t.conn.is_some())
}

#[cfg(test)]
mod thru_tests {
    use super::*;

    fn run(bytes: &[u8]) -> Vec<Vec<u8>> {
        let mut p = ThruParser::default();
        bytes
            .iter()
            .filter_map(|&b| p.feed(b).map(|(m, n)| m[..n].to_vec()))
            .collect()
    }

    #[test]
    fn channel_messages_pass_with_running_status() {
        assert_eq!(
            run(&[0x90, 60, 100, 62, 90, 0x80, 60, 0]),
            vec![vec![0x90, 60, 100], vec![0x90, 62, 90], vec![0x80, 60, 0]]
        );
        assert_eq!(run(&[0xC3, 5, 7]), vec![vec![0xC3, 5], vec![0xC3, 7]]);
        assert_eq!(run(&[0xE0, 0, 64, 0xD1, 40]), vec![vec![0xE0, 0, 64], vec![0xD1, 40]]);
    }

    #[test]
    fn clock_and_transport_are_dropped_even_inside_a_message() {
        assert_eq!(
            run(&[0xFA, 0xF8, 0x91, 0xF8, 64, 0xF8, 127, 0xFC]),
            vec![vec![0x91, 64, 127]]
        );
    }

    #[test]
    fn sysex_and_system_common_are_dropped() {
        assert_eq!(run(&[0xF0, 0x7D, 1, 2, 3, 0xF7, 0xB0, 74, 10]), vec![vec![0xB0, 74, 10]]);
        // Song position cancels running status: its data bytes and the bytes after it go nowhere.
        assert_eq!(run(&[0x90, 60, 100, 0xF2, 1, 2, 60, 0]), vec![vec![0x90, 60, 100]]);
        // Data bytes with no status before them.
        assert_eq!(run(&[60, 100, 0x90, 61, 1]), vec![vec![0x90, 61, 1]]);
    }

    #[test]
    fn bend_and_pressure_are_recognised() {
        for m in [&[0xE0u8, 0, 64][..], &[0xD3, 40], &[0xAF, 60, 9]] {
            assert!(is_bend_or_pressure(m));
        }
        for m in [&[0x90u8, 60, 9][..], &[0xB0, 64, 127], &[0xF0, 1, 0xF7], &[0xFA], &[]] {
            assert!(!is_bend_or_pressure(m));
        }
    }

    #[test]
    fn pedal_is_tracked_per_channel() {
        let mut down = 0u16;
        track_pedal(&mut down, &[0xB0, 64, 127]);
        track_pedal(&mut down, &[0xB5, 64, 20]);
        track_pedal(&mut down, &[0xB1, 1, 127]); // mod wheel
        track_pedal(&mut down, &[0x92, 64, 127]); // a note 64, not the pedal
        assert_eq!(down, 1 | 1 << 5);
        track_pedal(&mut down, &[0xB0, 64, 0]);
        assert_eq!(down, 1 << 5);
    }

    #[test]
    fn a_message_split_across_buffers_completes() {
        let mut p = ThruParser::default();
        assert!(p.feed(0x92).is_none());
        assert!(p.feed(48).is_none());
        assert_eq!(p.feed(70), Some(([0x92, 48, 70], 3)));
    }

    #[test]
    fn held_notes_end_with_note_offs() {
        let mut h = HeldNotes::default();
        h.track(&[0x90, 60, 100]);
        h.track(&[0x9C, 127, 1]);
        h.track(&[0x90, 62, 100]);
        h.track(&[0x90, 62, 0]); // note-on velocity 0 = off
        h.track(&[0x90, 0, 9]);
        h.track(&[0x80, 0, 0]);
        h.track(&[0xB0, 64, 127]); // not a note
        assert_eq!(h.drain(), vec![[0x80, 60, 0], [0x8C, 127, 0]]);
        assert!(h.drain().is_empty());
    }
}
