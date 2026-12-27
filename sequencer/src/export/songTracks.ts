// What a song's tracks play over its whole arrangement, for naming export
// files. A track can hold a different sound in each pattern, so a file is
// named after every sound its track is heard with, in song order.

import { composeLiveActiveScene, banksWithLiveActiveBank, type SequencerState, type Track } from '../state/store';
import { sourceLabel } from '../instruments/library';

export interface SongTrackFile {
  id: string;
  base: string; // r01_kick, m02_pad+poly6
  channel: number;
  sample: boolean; // plays samples at least once (hardware-only tracks have no audio)
}

// Every pattern the arrangement plays, in order, with that row's mutes.
function* playedPatterns(s: SequencerState): Generator<{ tracks: Track[]; mutes: Set<string> }> {
  const scenes = composeLiveActiveScene(s);
  const live = banksWithLiveActiveBank(s);
  let scene = null as (typeof scenes)[number];
  let current: Track[] | null = null;
  for (const row of s.arrangement.rows) {
    scene = scenes[row.scene] ?? scene;
    current = (scene ? scene.banks : live)[row.bank]?.tracks ?? current;
    if (current) yield { tracks: current, mutes: new Set(row.mutes) };
  }
}

const heard = (t: Track, mutes: Set<string>) =>
  !mutes.has(t.id) && t.source.kind !== 'empty' && t.steps.some((x) => x.on);

// Every sound on a track in those patterns → whether the song is written to
// play it. (Ghost can add notes to the others, so they are loaded too.)
export function songVoices(s: SequencerState): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const { tracks, mutes } of playedPatterns(s)) {
    for (const t of tracks) {
      if (t.source.kind !== 'voice') continue;
      out.set(t.source.id, out.get(t.source.id) || heard(t, mutes));
    }
  }
  return out;
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

export function songTrackFiles(s: SequencerState): SongTrackFile[] {
  const found = new Map<string, { labels: string[]; sample: boolean; n: string; drum: boolean }>();
  for (const { tracks, mutes } of playedPatterns(s)) {
    let r = 0;
    let m = 0;
    for (const t of tracks) {
      const drum = t.section === 'drum';
      const n = `${drum ? 'r' : 'm'}${String(drum ? ++r : ++m).padStart(2, '0')}`;
      if (!heard(t, mutes)) continue;
      const f = found.get(t.id) ?? { labels: [], sample: false, n, drum };
      const label = slug(sourceLabel(t.source));
      if (label && !f.labels.includes(label)) f.labels.push(label);
      if (t.source.kind === 'voice') f.sample = true;
      found.set(t.id, f);
    }
  }
  const used = new Set<string>();
  const files = [...found].map(([id, f]) => {
    let base = [f.n, f.labels.slice(0, 3).join('+')].filter(Boolean).join('_');
    while (used.has(base)) base += '_';
    used.add(base);
    return { id, base, channel: f.drum ? 9 : 0, sample: f.sample };
  });
  return files.sort((a, b) => (a.base < b.base ? -1 : 1));
}
