import { expect, it, vi } from 'vitest';
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => null, isTauri: () => false, convertFileSrc: (p: string) => p }));
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.useFakeTimers();
let frame: (() => void) | null = null;
vi.stubGlobal('requestAnimationFrame', (fn: () => void) => ((frame = fn), 1));
vi.stubGlobal('cancelAnimationFrame', () => {});

const { useSequencerStore: S } = await import('../state/store');
const G = await import('./ghost');

// Highest and lowest density/chaos over 200 bars with Ghost on in a set.
function run(arranged: boolean, lock = false) {
  S.getState().initProject();
  if (lock) S.getState().setTrackLockTiming(S.getState().tracks[0].id, true, true);
  S.setState((s) => ({
    workMode: 'perform',
    density: 0.41,
    chaos: 0.12,
    playing: false,
    sceneGraph: { ...s.sceneGraph, enabled: true },
    arrangement: { ...s.arrangement, active: arranged, loop: true, rows: [{ scene: 0, bank: 0, bars: 400, mutes: [] }] },
  }));
  G.resetGhost();
  S.setState({ playing: true });
  const seen = { density: new Set<number>(), chaos: new Set<number>(), notes: new Set<number>() };
  for (let bar = 0; bar < 200; bar++) {
    G.beforeBarCommit();
    G.tickBar(bar * 32);
    for (let i = 0; i < 20; i++) frame?.();
    seen.density.add(S.getState().density);
    seen.chaos.add(S.getState().chaos);
    for (const t of S.getState().tracks) seen.notes.add(G.getGhostLeadMutation(t.id));
  }
  S.setState({ playing: false });
  return seen;
}

it('in a BROADCAST set, leaves an arranged song as written', () => {
  G.initGhost();
  G.setNextSongProvider(() => null);
  G.setSongLengthProvider(() => 10000);
  const a = run(true);
  expect([...a.density]).toEqual([0.41]);
  expect([...a.chaos]).toEqual([0.12]);
  expect([...a.notes]).toEqual([0]);
  expect(run(false).density.size).toBeGreaterThan(5);
});

it('in a BROADCAST set, plays an arranged song that has locked tracks', () => {
  G.setNextSongProvider(() => null);
  expect(run(true, true).density.size).toBeGreaterThan(5);
});

it('in Sequence, Ghost still plays an arranged song when turned on', () => {
  G.setNextSongProvider(null);
  expect(run(true).density.size).toBeGreaterThan(5);
});
