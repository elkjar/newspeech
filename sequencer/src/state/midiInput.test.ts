import { expect, it, vi } from 'vitest';

// The midi input is a setting of this Mac (localStorage), not of the song:
// opening a song, old or new, must leave it alone.
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => null, isTauri: () => false, convertFileSrc: (p: string) => p }));
vi.useFakeTimers();
const KEY = 'newspeech.sequencer.midiRecInputPort';
const mem = new Map<string, string>([[KEY, 'TELEX']]);
vi.stubGlobal('localStorage', {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
});
vi.stubGlobal('requestAnimationFrame', () => 0);
vi.stubGlobal('cancelAnimationFrame', () => {});

it('keeps the midi input across launches and across songs', async () => {
  const { useSequencerStore: S } = await import('./store');
  const P = await import('./persist');
  expect(S.getState().midiRecInputPort).toBe('TELEX'); // read back at launch

  S.getState().initProject();
  expect(S.getState().midiRecInputPort).toBe('TELEX');
  const song = JSON.parse(P.exportProject());
  expect(song).not.toHaveProperty('midiRecInputPort');
  for (const old of [null, 'KEYS']) {
    expect(P.importProject(JSON.stringify({ ...song, midiRecInputPort: old }))).toBe(true);
    expect(S.getState().midiRecInputPort).toBe('TELEX');
  }

  S.getState().setMidiRecInputPort('KEYS');
  expect(mem.get(KEY)).toBe('KEYS');
  S.getState().setMidiRecInputPort(null);
  expect(mem.has(KEY)).toBe(false);
});
