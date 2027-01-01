import { describe, it, expect, vi, beforeEach } from 'vitest';

// The record input's channels 1-8 on melodic tracks 1-8 (midiRecByChannel),
// from the parsed message to the bytes sent out by instrument rows.

const inst = (id: string, channel: number, section = 'melodic') => ({
  id, section, octave: 0, length: 16, steps: [{ on: false }], inputArmed: false,
  source: { kind: 'instrument' }, midi: { portName: null, channel, note: null },
});
const setStepOn = vi.fn();
const state = {
  tracks: [inst('drum', 9, 'drum'), inst('a', 2), inst('b', 5)],
  focusedTrackId: 'a', hoveredStep: null as { trackId: string; index: number } | null, playing: false,
  midiRecInputPort: 'TELEX', midiRecByChannel: true, midiOutDeviceId: 'OUT', rootNote: 60, scale: 'chromatic',
  setStepOn, setStepPitch: vi.fn(), setStepVelocity: vi.fn(),
};
const sent: number[][] = [];
vi.mock('../state/store', () => ({ useSequencerStore: { getState: () => state }, RATE_STRIDE: {}, MAX_STEPS: 64 }));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, a: { bytes: number[] }) => { if (cmd === 'midi_send') sent.push(a.bytes); }),
}));
vi.mock('../audio/scheduler', () => ({ scheduler: {} }));
vi.mock('../audio/engineClock', () => ({ engineNow: () => 0, engineTimeToPerfMs: (n: number) => n }));
vi.mock('../audio/nativeEngine', () => ({ triggerSample: vi.fn(), releaseNote: vi.fn(), releaseTrack: vi.fn() }));
vi.mock('../audio/samplePlayer', () => ({ samplePlayer: {} }));
vi.mock('../instruments/voiceEditsStore', () => ({ resolveVoiceEnvelope: () => null, voiceIsEndless: () => false }));
vi.mock('../audio/scale', () => ({ snapToScale: (n: number) => n, scaleDegreeOf: () => 0 }));

const rec = await import('./recordInput');
// Channels as on the front panel, 1-based.
const on = (ch: number, num: number) => rec.tryRecordNote({ ch: ch - 1, msg: 'note', num, value: 127, port: 'TELEX' });
const off = (ch: number, num: number) => rec.tryRecordNoteOff({ ch: ch - 1, msg: 'noteoff', num, port: 'TELEX' });
const pedal = (ch: number, value: number) =>
  rec.trySustainPedal({ ch: ch - 1, msg: 'cc', num: 64, value, port: 'TELEX' });

beforeEach(() => {
  pedal(16, 0);
  state.midiRecByChannel = true;
  state.hoveredStep = null;
  sent.length = 0;
  setStepOn.mockClear();
});

describe('channels 1-8 on tracks 1-8', () => {
  it('plays the channel\'s melodic track (drums not counted), 9-16 the active one', () => {
    on(2, 60); off(2, 60); on(16, 62); off(16, 62);
    expect(sent).toEqual([[0x95, 60, 127], [0x85, 60, 0], [0x92, 62, 127], [0x82, 62, 0]]);
  });
  it('keeps the same note on two channels apart', () => {
    on(1, 60); on(2, 60); off(1, 60);
    expect(sent).toEqual([[0x92, 60, 127], [0x95, 60, 127], [0x82, 60, 0]]);
    off(2, 60);
    expect(sent.at(-1)).toEqual([0x85, 60, 0]);
  });
  it('is silent on a channel with no track', () => {
    expect(on(7, 60)).toBe(true);
    off(7, 60);
    expect(sent).toEqual([]);
  });
  it('sends every channel to the active track when off', () => {
    state.midiRecByChannel = false;
    on(2, 60); off(2, 60);
    expect(sent).toEqual([[0x92, 60, 127], [0x82, 60, 0]]);
  });
  it('ends a note on its own track when switched off while it sounds', () => {
    on(2, 60); state.midiRecByChannel = false; off(2, 60);
    expect(sent).toEqual([[0x95, 60, 127], [0x85, 60, 0]]);
  });
  it('writes a hovered step from the keyboard only', () => {
    state.hoveredStep = { trackId: 'a', index: 0 };
    on(1, 60); off(1, 60);
    expect(setStepOn).not.toHaveBeenCalled();
    on(16, 60); off(16, 60);
    expect(setStepOn).toHaveBeenCalledWith('a', 0, true);
  });
  it("leaves the keyboard's pedal to the keyboard", () => {
    pedal(16, 127); sent.length = 0;
    on(2, 60); off(2, 60); pedal(2, 127);
    expect(sent).toEqual([[0x95, 60, 127], [0x85, 60, 0]]);
  });
});
