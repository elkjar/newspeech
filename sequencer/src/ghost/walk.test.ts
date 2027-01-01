// A set switched to walk by itself: a written song hands to the next slot at
// its end, behind the tail-out; with the switch off it loops as before.
import { expect, it, vi } from 'vitest';
import type { Song } from '../state/store';
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => null, isTauri: () => false, convertFileSrc: (p: string) => p }));
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.useFakeTimers();
vi.stubGlobal('requestAnimationFrame', () => 1);
vi.stubGlobal('cancelAnimationFrame', () => {});

const { useSequencerStore: S } = await import('../state/store');
const G = await import('./ghost');

function setUp(autoAdvance: boolean, tailOutBars: number): void {
  const s = S.getState();
  const song = { name: 'b' } as unknown as Song;
  const songs = s.performance.songs.map((_, i) => (i < 2 ? song : null));
  S.setState({
    playing: true,
    arrangement: { ...s.arrangement, active: true, loop: true, cursor: 0, cursorStartStep: 0, pendingEnd: false, rows: [{ scene: 0, bank: 0, bars: 2, mutes: [] }] },
    performance: { ...s.performance, songs, activeSong: 0, pendingSong: null, tailOutBarsRemaining: 0, tailOutBars, autoAdvance },
  });
}
const bars = (n: number) => { for (let bar = 0; bar < n; bar++) G.tickBar(bar * 32); };

it('walks to the next song after one pass, behind the tail-out', () => {
  G.initGhost();
  G.setNextSongProvider(null);
  setUp(true, 3);
  bars(2);
  expect(S.getState().performance.pendingSong).toBe(null);
  bars(3);
  expect(S.getState().performance.pendingSong).toBe(1);
  expect(S.getState().performance.tailOutBarsRemaining).toBe(3);
});

it('leaves a looping song looping when the set does not walk', () => {
  G.setNextSongProvider(null);
  setUp(false, 3);
  bars(12);
  expect(S.getState().performance.pendingSong).toBe(null);
  expect(S.getState().performance.activeSong).toBe(0);
});

it('ends after the last song even when that song is set to loop', () => {
  G.setNextSongProvider(null);
  setUp(true, 3);
  S.setState((s) => ({ performance: { ...s.performance, activeSong: 1 } }));
  bars(3);
  expect(S.getState().performance.pendingSong).toBe(null);
  expect(S.getState().arrangement.pendingEnd).toBe(true);
});
