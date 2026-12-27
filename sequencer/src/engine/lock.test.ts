import { expect, it, vi } from 'vitest';
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => null, isTauri: () => false, convertFileSrc: (p: string) => p }));
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.useFakeTimers();
const { useSequencerStore: S } = await import('../state/store');
const s = () => S.getState();

it('shift-click locks a track in every pattern and scene; a click only here', () => {
  s().initProject();
  const id = s().tracks[2].id;
  s().snapBank(0);
  s().snapScene(0);
  s().snapScene(1);
  const locks = () => [
    s().tracks, s().banks[0]!.tracks,
    ...s().composition.scenes.flatMap((c) => (c ? [c.tracks, ...c.banks.flatMap((b) => (b ? [b.tracks] : []))] : [])),
  ].map((ts) => ts.filter((t) => t.lockTiming).map((t) => t.id).join());
  s().setTrackLockTiming(id, true);
  expect(locks().filter(Boolean)).toEqual([id]);
  s().setTrackLockTiming(id, true, true);
  expect(new Set(locks())).toEqual(new Set([id]));
  expect(locks().length).toBeGreaterThan(4);
  s().setTrackLockTiming(id, false, true);
  expect(new Set(locks())).toEqual(new Set(['']));
});
