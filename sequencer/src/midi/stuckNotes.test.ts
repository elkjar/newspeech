import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Every note that starts ends: overlapping live notes, endless voices, and
// sequenced MIDI notes when the transport stops.

const track = (id: string, source: object) => ({
  id, section: 'melodic', octave: 0, length: 16, steps: [], inputArmed: false,
  source, midi: { portName: null, channel: 2, note: null },
});
const state = {
  tracks: [track('v', { kind: 'voice', id: 'loop' }), track('m', { kind: 'instrument' })],
  focusedTrackId: 'v', hoveredStep: null, playing: false,
  midiRecInputPort: 'TELEX', midiRecByChannel: true, midiOutDeviceId: 'OUT', rootNote: 60, scale: 'chromatic',
};
const sent: number[][] = [];
const triggerSample = vi.fn();
const releaseNote = vi.fn();
const releaseTrack = vi.fn();
vi.mock('../state/store', () => ({ useSequencerStore: { getState: () => state }, RATE_STRIDE: {}, MAX_STEPS: 64 }));
vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => false,
  invoke: vi.fn(async (cmd: string, a: { bytes: number[] }) => { if (cmd === 'midi_send') sent.push(a.bytes); }),
}));
vi.mock('../audio/scheduler', () => ({ scheduler: {} }));
// Engine time is performance time in seconds.
vi.mock('../audio/engineClock', () => ({ engineNow: () => performance.now() / 1000, engineTimeToPerfMs: (n: number) => n * 1000 }));
vi.mock('../audio/nativeEngine', () => ({ triggerSample, releaseNote, releaseTrack }));
vi.mock('../audio/samplePlayer', () => ({ samplePlayer: { pickNativeSample: () => ({ path: 'p', voiceGain: 1, pitch: 1, loop: 1 }) } }));
vi.mock('../instruments/voiceEditsStore', () => ({ resolveVoiceEnvelope: () => undefined, voiceIsEndless: () => true }));
vi.mock('../audio/scale', () => ({ snapToScale: (n: number) => n, scaleDegreeOf: () => 0 }));

vi.stubGlobal('window', globalThis);
const rec = await import('./recordInput');
const { sendMIDINote, cancelScheduledMidi } = await import('../audio/midiOut');
const { monitorDrum, silenceTrack } = await import('../audio/monitor');
const { isTrackSounding, setVoices, trackRing } = await import('../audio/trackActivity');
const on = (ch: number, num: number) => rec.tryRecordNote({ ch: ch - 1, msg: 'note', num, value: 127, port: 'TELEX' });
const off = (ch: number, num: number) => rec.tryRecordNoteOff({ ch: ch - 1, msg: 'noteoff', num, port: 'TELEX' });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  sent.length = 0;
  [triggerSample, releaseNote, releaseTrack].forEach((f) => f.mockClear());
});
afterEach(() => {
  cancelScheduledMidi();
  vi.useRealTimers();
});

describe('live notes', () => {
  it('ends both voices of two note-ons that share one note-off', () => {
    on(1, 60); on(1, 60); off(1, 60);
    const started = triggerSample.mock.calls.map((c) => c[1].noteId);
    expect(started).toHaveLength(2);
    expect(releaseNote.mock.calls.map((c) => c[0])).toEqual(started);
  });
  it('gives an endless voice a limit, on keys and on drum pads', () => {
    on(1, 60); off(1, 60);
    monitorDrum(state.tracks[0] as never, 1);
    expect(triggerSample.mock.calls.map((c) => c[1].envelopeHold)).toEqual([30, 0.25]);
  });
  it('shows an instrument row sounding until its note-off', () => {
    on(2, 60);
    expect(isTrackSounding('m')).toBe(true);
    off(2, 60);
    expect(isTrackSounding('m')).toBe(false);
  });
});

describe('sequenced MIDI notes', () => {
  const at = (s: number) => performance.now() / 1000 + s;
  it('get their note-off on a stop, and queued ones never start', () => {
    sendMIDINote('OUT', 2, 60, 1, at(0.01), 9, 'm');
    sendMIDINote('OUT', 2, 64, 1, at(0.2), 9, 'm');
    vi.advanceTimersByTime(100);
    expect(isTrackSounding('m')).toBe(true);
    cancelScheduledMidi();
    vi.advanceTimersByTime(20000);
    expect(sent).toEqual([[0x92, 60, 127], [0x82, 60, 0]]);
    expect(isTrackSounding('m')).toBe(false);
  });
  it('send the note-off before the next note-on at the same moment', () => {
    const t = at(0);
    sendMIDINote('OUT', 2, 60, 1, t + 0.1, 0.1, 'm');
    sendMIDINote('OUT', 2, 60, 1, t + 0.2, 0.1, 'm');
    vi.advanceTimersByTime(1000);
    expect(sent.map((b) => b[0])).toEqual([0x92, 0x82, 0x92, 0x82]);
  });
  it('are ended by silencing their track only', () => {
    sendMIDINote('OUT', 2, 60, 1, at(0), 9, 'm');
    sendMIDINote('OUT', 3, 61, 1, at(0), 9, 'other');
    silenceTrack('m');
    expect(sent.at(-1)).toEqual([0x82, 60, 0]);
    expect(releaseTrack).toHaveBeenCalledWith('m');
    expect(isTrackSounding('other')).toBe(true);
  });
});

describe('the ring around record', () => {
  it('follows level, keeps a silent running voice visible, and is solid for MIDI out', () => {
    setVoices([['loud', 0], ['mid', -24], ['silent', -60]]);
    expect(trackRing('loud')).toBe(1);
    expect(trackRing('mid')).toBeCloseTo(0.725);
    expect(trackRing('silent')).toBe(0.45);
    expect(trackRing('off')).toBeNull();
    setVoices([]);
    expect(trackRing('loud')).toBeNull();
    sendMIDINote('OUT', 1, 60, 100, 0, 1, 'm');
    vi.advanceTimersByTime(1);
    expect(trackRing('m')).toBe(1);
  });
});
