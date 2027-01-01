import { describe, it, expect, vi, beforeEach } from 'vitest';

// The record keyboard's sustain pedal, from the parsed message to the bytes
// sent out (instrument rows) or the voice release held back (Sequence's voices).

const inst = (id: string, channel: number) => ({
  id, section: 'melodic', octave: 0, length: 16, steps: [], inputArmed: false,
  source: { kind: 'instrument' }, midi: { portName: null, channel, note: null },
});
const voice = { ...inst('v', 0), source: { kind: 'voice', id: 'x' } };
const state = {
  tracks: [inst('a', 2), inst('b', 5), voice],
  focusedTrackId: 'a', hoveredStep: null, playing: false,
  midiRecInputPort: 'KEYS' as string | null, midiOutDeviceId: 'OUT', rootNote: 60, scale: 'chromatic',
};
const sent: number[][] = [];
const releaseNote = vi.fn();
const triggerSample = vi.fn();
vi.mock('../state/store', () => ({ useSequencerStore: { getState: () => state }, RATE_STRIDE: {}, MAX_STEPS: 64 }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, a: { bytes: number[] }) => { if (cmd === 'midi_send') sent.push(a.bytes); }),
}));
vi.mock('../audio/scheduler', () => ({ scheduler: {} }));
vi.mock('../audio/engineClock', () => ({ engineNow: () => 0, engineTimeToPerfMs: (n: number) => n }));
vi.mock('../audio/nativeEngine', () => ({ triggerSample, releaseNote, releaseTrack: vi.fn() }));
vi.mock('../audio/samplePlayer', () => ({ samplePlayer: { pickNativeSample: () => ({ path: 'p', voiceGain: 1, pitch: 1 }) } }));
vi.mock('../instruments/voiceEditsStore', () => ({ resolveVoiceEnvelope: () => ({ release: 0.2 }), voiceIsEndless: () => false }));
vi.mock('../audio/scale', () => ({ snapToScale: (n: number) => n, scaleDegreeOf: () => 0 }));

const rec = await import('./recordInput');
const { midiPanic } = await import('../audio/midiOut');
const on = (num: number) => rec.tryRecordNote({ ch: 0, msg: 'note', num, value: 127, port: 'KEYS' });
const off = (num: number) => rec.tryRecordNoteOff({ ch: 0, msg: 'noteoff', num, port: 'KEYS' });
const pedal = (value: number, port = 'KEYS') => rec.trySustainPedal({ ch: 0, msg: 'cc', num: 64, value, port });

beforeEach(() => {
  state.midiRecInputPort = 'KEYS';
  pedal(0);
  state.focusedTrackId = 'a';
  sent.length = 0;
  releaseNote.mockClear();
  triggerSample.mockClear();
});

describe('sustain pedal', () => {
  it('goes out on the instrument row, half-pedal values included, notes unchanged', () => {
    on(60); pedal(127); off(60); pedal(40); pedal(0);
    expect(sent).toEqual([[0x92, 60, 127], [0xb2, 64, 127], [0x82, 60, 0], [0xb2, 64, 40], [0xb2, 64, 0]]);
  });
  it('follows a track change and lifts on both', () => {
    pedal(127); state.focusedTrackId = 'b'; on(62); pedal(0);
    expect(sent).toEqual([[0xb2, 64, 127], [0xb5, 64, 127], [0x95, 62, 127], [0xb2, 64, 0], [0xb5, 64, 0]]);
    off(62);
  });
  it("holds Sequence's own voices until pedal-up", () => {
    state.focusedTrackId = 'v';
    pedal(127); on(60); off(60);
    expect(releaseNote).not.toHaveBeenCalled();
    pedal(0);
    expect(releaseNote).toHaveBeenCalledTimes(1);
  });
  it('ends the first voice when a pedalled key is struck again', () => {
    state.focusedTrackId = 'v';
    pedal(127); on(60); off(60); on(60);
    expect(releaseNote).toHaveBeenCalledTimes(1);
    off(60);
  });
  it('is lifted by a panic, then sent again with the next note', () => {
    pedal(127); midiPanic(); on(60);
    expect(sent).toEqual([[0xb2, 64, 127], [0xb2, 64, 0], [0xb2, 64, 127], [0x92, 60, 127]]);
    off(60);
  });
  it('ignores other ports, and lifts after the pick changes or the keyboard goes', () => {
    expect(pedal(127, 'OTHER')).toBe(false);
    pedal(127); state.midiRecInputPort = 'OTHER'; pedal(0);
    expect(sent).toEqual([[0xb2, 64, 127], [0xb2, 64, 0]]);
    state.midiRecInputPort = 'KEYS';
    pedal(127); rec.releasePedalIfGone([]);
    expect(sent.at(-1)).toEqual([0xb2, 64, 0]);
  });
});
