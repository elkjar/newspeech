import { describe, it, expect, vi, beforeEach } from 'vitest';

// The tilt page driven end to end with the Launchpad transport and the store
// stubbed: what it draws on the physical surface, and what pad presses do.

type T = {
  id: string;
  section: 'melodic' | 'drum';
  mute: boolean;
  solo: boolean;
  octave: number;
  rate: string;
  length: number;
  steps: Array<{ on: boolean; tieToNext?: boolean }>;
  source: { kind: string; id?: string };
  inputArmed: boolean;
};
const track = (id: string, section: T['section']): T => ({
  id,
  section,
  mute: false,
  solo: false,
  octave: 0,
  rate: '1/16',
  length: 16,
  steps: Array.from({ length: 16 }, (_, i) => ({ on: i === 0 })),
  source: { kind: 'voice', id: 'v' },
  inputArmed: false,
});

const state = {
  tracks: [track('m1', 'melodic'), track('m2', 'melodic'), track('d1', 'drum'), track('d2', 'drum')],
  focusedTrackId: null as string | null,
  hoveredStep: null,
  scale: 'major',
  rootNote: 60,
  playing: false,
  viewSection: 'melodic',
  banks: [] as unknown[],
  activeBank: null,
  pendingBank: null,
  globalStep: 0,
  sceneStartStep: 0,
  performance: { activeSong: 0, pendingSong: null, songs: [{ scenes: [{}], activeScene: 0 }] },
  composition: { scenes: [{}, {}], activeScene: 0, pendingScene: null },
  setFocusedTrackId: vi.fn((id: string) => {
    state.focusedTrackId = id;
  }),
  setTrackMute: vi.fn((id: string, mute: boolean) => {
    state.tracks = state.tracks.map((t) => (t.id === id ? { ...t, mute } : t));
  }),
  loadScene: vi.fn(),
  setViewSection: vi.fn((v: string) => {
    state.viewSection = v;
  }),
};

vi.mock('../state/store', () => ({
  useSequencerStore: { getState: () => state, subscribe: () => () => {} },
  RATE_STRIDE: { '1/16': 2 },
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => {}) }));
const switchToSong = vi.fn();
vi.mock('../state/songFileSync', () => ({ switchToSong }));
vi.mock('../audio/scheduler', () => ({ scheduler: { onStep: () => () => {} } }));
vi.mock('../audio/transport', () => ({ togglePlayback: vi.fn(async () => {}) }));
const monitor = {
  monitorNote: vi.fn(),
  monitorRelease: vi.fn(),
  monitorDrum: vi.fn(),
  monitorChord: vi.fn(),
  monitorChordRelease: vi.fn(),
};
vi.mock('../audio/monitor', () => monitor);
const rec = {
  writeDrumHit: vi.fn(),
  writeRecordedNote: vi.fn(() => null),
  writeRecordedChord: vi.fn(() => null),
  finalizeRecordedNote: vi.fn(),
  resolveInputTarget: vi.fn(() => null),
};
vi.mock('./recordInput', () => rec);

// Fake transport: one pad, remember the last full surface and per-pad writes.
let listener: ((device: number, e: unknown) => void) | null = null;
const surface = new Uint8Array(80);
vi.mock('./launchpad', () => ({
  getConnectedCount: () => 1,
  onLaunchpadConnectionChange: () => () => {},
  onLaunchpadEvent: (cb: typeof listener) => {
    listener = cb;
    return () => {};
  },
  // Only device 0 exists; repaintBoth also paints slot 1, which goes nowhere.
  bulkRedraw: (d: number, s: Uint8Array) => {
    if (d === 0) surface.set(s);
  },
  setPadColor: (d: number, i: number, v: number) => {
    if (d === 0) surface[i] = v;
  },
  setTopColor: (d: number, i: number, v: number) => {
    if (d === 0) surface[64 + i] = v;
  },
  setSideColor: (d: number, i: number, v: number) => {
    if (d === 0) surface[72 + i] = v;
  },
  setPulse: vi.fn(),
  setTopPulse: vi.fn(),
}));

const lp = await import('./launchpadBindings');

const press = (element: 'pad' | 'top' | 'side', index: number, velocity = 100) =>
  listener!(0, { addr: { element, index }, pressed: true, velocity });
const release = (element: 'pad' | 'top' | 'side', index: number) =>
  listener!(0, { addr: { element, index }, pressed: false, velocity: 0 });

describe('tilt page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('takes over the pad and draws PLAY in the turned view', () => {
    lp.attachLaunchpadBindings();
    lp.setLaunchpadTilted(true);
    expect(lp.isLaunchpadTilted()).toBe(true);
    // Mode row = physical right column: PLAY lit, DRUM/MUTE/SET dim.
    expect(surface[72 + 0]).toBe(110);
    expect([surface[73], surface[74], surface[75]]).toEqual([12, 12, 12]);
    // Rail row 0 (top of the left edge) = physical top-row button 7. With
    // nothing focused the keys play the first melodic track, so it's lit.
    expect(surface[64 + 7]).toBe(127);
    expect(surface[64 + 6]).toBe(25); // m2, present
    expect(surface[64 + 5]).toBe(0); // no third melodic track
    // Bottom-left of the turned grid = physical top-left pad 0 = a root (C1).
    expect(surface[0]).toBe(50);
  });

  it('plays the selected track with velocity, bottom row = octave 1', () => {
    // Turned bottom-left (row 7, col 0) is physical pad 0 → C1 = MIDI 24.
    press('pad', 0, 90);
    expect(monitor.monitorNote).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'm1' }),
      24,
      90 / 127,
      expect.any(Number),
    );
    // Never authors onto a hovered step.
    expect(rec.writeRecordedNote).toHaveBeenCalledWith(expect.anything(), 24, 90 / 127, null);
    release('pad', 0);
    expect(monitor.monitorRelease).toHaveBeenCalled();
    // One row up (row 6, col 0 = physical pad 1) is C2.
    press('pad', 1, 100);
    expect(monitor.monitorNote.mock.calls[1][1]).toBe(36);
    release('pad', 1);
  });

  it('rail picks the track the keys play', () => {
    press('top', 6); // rail row 1 → m2
    expect(state.setFocusedTrackId).toHaveBeenCalledWith('m2');
    press('pad', 0);
    expect(monitor.monitorNote.mock.calls[0][0].id).toBe('m2');
    release('pad', 0);
  });

  it('DRUM: rail shows drum tracks, rows hit them; keys keep their track', () => {
    press('side', 1);
    expect(surface[72 + 1]).toBe(110);
    expect(state.viewSection).toBe('drum'); // the app follows to the drum section
    // Row 1 of the turned grid = physical column 6.
    press('pad', 0 * 8 + 6, 80);
    expect(monitor.monitorDrum).toHaveBeenCalledWith(expect.objectContaining({ id: 'd2' }), 80 / 127);
    release('pad', 6);
    press('top', 7); // focus d1 from the rail
    expect(state.focusedTrackId).toBe('d1');
    press('side', 0); // back to PLAY
    expect(state.viewSection).toBe('melodic');
    press('pad', 0);
    expect(monitor.monitorNote.mock.calls[0][0].id).toBe('m2');
    release('pad', 0);
  });

  it('MUTE toggles the row, and flips sections on a second press', () => {
    press('side', 2);
    // Both rows live: lit floor across the row (step 1 on, the rest floor), rail bright.
    expect(surface[7]).toBe(100); // row 0, col 0 = m1 step 1
    expect(surface[15]).toBe(16); // row 0, col 1 = floor
    expect(surface[64 + 7]).toBe(100);
    press('pad', 7); // row 0 → m1
    expect(state.setTrackMute).toHaveBeenCalledWith('m1', true);
    // The store sub is stubbed, so repaint by re-entering the mode.
    press('side', 0);
    press('side', 2);
    expect(surface[7]).toBe(0); // muted row dark
    expect(surface[15]).toBe(0);
    expect(surface[64 + 7]).toBe(10); // rail dim, not off
    expect(surface[14]).toBe(16); // m2 (row 1) still live
    press('side', 2); // now drum rows
    expect(state.viewSection).toBe('drum');
    press('pad', 7); // row 0 → d1
    expect(state.setTrackMute).toHaveBeenCalledWith('d1', true);
  });

  it('SET fires scenes; side 7 is play/stop and does not switch modes', async () => {
    const before = state.viewSection;
    press('side', 3);
    expect(state.viewSection).toBe(before); // SET leaves the view alone
    // Column 0 = active song, one row up from the bottom = scene 1 → physical pad 1.
    press('pad', 1);
    expect(state.loadScene).toHaveBeenCalledWith(1);
    const { togglePlayback } = await import('../audio/transport');
    press('side', 7);
    expect(togglePlayback).toHaveBeenCalled();
    expect(surface[72 + 3]).toBe(110);
  });

  it('SET shows a song that has no scenes (banks / song mode) by its first cell', () => {
    const prev = state.performance;
    state.performance = {
      activeSong: 0,
      pendingSong: null,
      songs: [{ scenes: [{}], activeScene: 0 }, { scenes: [null, null], activeScene: null }],
    } as unknown as typeof state.performance;
    const prevComp = state.composition;
    state.composition = { scenes: [null, null], activeScene: null, pendingScene: null } as unknown as typeof state.composition;
    press('side', 0);
    press('side', 3);
    // Bottom row, left → right: song 1 at bottom-left (physical pad 0), song 2
    // beside it (physical pad 8).
    expect(surface[0]).toBe(127); // the live song
    expect(surface[8]).toBe(60); // the next song
    expect(surface[1]).toBe(0); // nothing stacked above a song with no scenes
    // Tapping song 2 switches to it.
    press('pad', 8);
    expect(switchToSong).toHaveBeenCalledWith(1);
    state.performance = prev;
    state.composition = prevComp;
  });

  it('turning tilt off gives the pad back to the step page', () => {
    lp.setLaunchpadTilted(false);
    expect(surface[72 + 0]).toBe(12); // step page play button, stopped
  });
});
