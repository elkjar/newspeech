import { describe, expect, it, vi } from 'vitest';
import type { SequencerState, Track } from '../state/store';
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => null, isTauri: () => false, convertFileSrc: (p: string) => p }));
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.useFakeTimers();
const { useSequencerStore } = await import('../state/store');
const { songTrackFiles, songVoices } = await import('./songTracks');

// Two patterns in one scene: the melodic track changes sound between them, one
// drum is muted throughout, and one track plays a hardware synth.
function song(): SequencerState {
  const s = useSequencerStore.getState();
  const base = s.tracks;
  const drums = base.filter((t) => t.section === 'drum');
  const melodic = base.filter((t) => t.section !== 'drum');
  const on = (t: Track, source: Track['source']): Track => ({
    ...t,
    source,
    steps: t.steps.map((x, i) => ({ ...x, on: i === 0 })),
  });
  const off = (t: Track): Track => ({ ...t, steps: t.steps.map((x) => ({ ...x, on: false })) });
  const pattern = (lead: string) =>
    base.map((t) => {
      if (t.id === drums[0].id) return on(t, { kind: 'voice', id: 'a-kick' });
      if (t.id === drums[1].id) return on(t, { kind: 'voice', id: 'a-snare' });
      if (t.id === melodic[0].id) return on(t, { kind: 'voice', id: lead });
      if (t.id === melodic[1].id) return on(t, { kind: 'instrument', id: 'a-synth' });
      return off(t);
    });
  const bank = (tracks: Track[]) => ({ ...(s.banks.find(Boolean) ?? {}), tracks }) as SequencerState['banks'][number];
  const banks = s.banks.map((b, i) => (i === 0 ? bank(pattern('a-pad')) : i === 1 ? bank(pattern('a-lead')) : b));
  const mutes = [drums[1].id];
  return {
    ...s,
    tracks: pattern('a-pad'),
    banks,
    activeBank: 0,
    composition: { ...s.composition, scenes: s.composition.scenes.map(() => null), activeScene: null },
    arrangement: { ...s.arrangement, rows: [0, 1].map((b) => ({ ...s.arrangement.rows[0], scene: 0, bank: b, bars: 4, mutes })) },
  } as SequencerState;
}

describe('song export tracks', () => {
  it('names a file for each track that is heard, after every sound it plays', () => {
    const files = songTrackFiles(song());
    expect(files).toHaveLength(3);
    const lead = files.find((f) => f.base.startsWith('m01'))!;
    expect(lead.base.split('+')).toHaveLength(2);
    expect(lead).toMatchObject({ sample: true, channel: 0 });
    expect(files.find((f) => f.base.startsWith('r01'))).toMatchObject({ sample: true, channel: 9 });
    expect(files.some((f) => f.base.startsWith('r02'))).toBe(false); // muted
    expect(files.find((f) => f.base.startsWith('m02'))).toMatchObject({ sample: false }); // hardware
    expect(new Set(files.map((f) => f.base)).size).toBe(files.length);
  });

  it('loads every sound but only counts the written ones', () => {
    const v = songVoices(song());
    expect(v.get('a-kick')).toBe(true);
    expect(v.get('a-lead')).toBe(true);
    expect(v.get('a-snare')).toBe(false);
    expect(v.has('a-synth')).toBe(false);
  });
});
