import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => null, isTauri: () => false, convertFileSrc: (p: string) => p }));

vi.useFakeTimers();
const mem = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
});
vi.stubGlobal('requestAnimationFrame', () => 0);
vi.stubGlobal('cancelAnimationFrame', () => {});

type Store = typeof import('./store');
let S: Store['useSequencerStore'];
let P: typeof import('./persist');
let M: typeof import('./workMode');
let D: typeof import('./document');
const s = () => S.getState();
const LEAD = 't9';
const VOICE = { kind: 'voice', id: 'user-instruments-test-test' } as never;

let song = '';
beforeAll(async () => {
  S = (await import('./store')).useSequencerStore;
  P = await import('./persist');
  M = await import('./workMode');
  D = await import('./document');
  // Two scenes, three patterns each, and an arrangement with row mutes.
  s().initProject();
  for (let b = 0; b < 3; b++) {
    if (b) s().startBlankBank(b);
    s().setStepPitch(LEAD, 0, b + 1);
    note(0, b + 1);
  }
  s().queueBank(0);
  s().snapScene(0);
  s().snapScene(1);
  S.setState((x) => ({
    arrangement: {
      ...x.arrangement,
      active: true,
      rows: [
        { scene: 0, bank: 0, bars: 1, mutes: ['t1'] },
        { scene: 0, bank: 1, bars: 1, mutes: ['t2', LEAD] },
        { scene: 1, bank: 2, bars: 1, mutes: [] },
      ],
    },
  }));
  song = P.exportProject();
});

function note(i: number, pitch: number) {
  S.setState((x) => ({
    tracks: x.tracks.map((t) =>
      t.id === LEAD
        ? { ...t, steps: t.steps.map((q, k) => (k === i ? { ...q, on: true, pitch } : q)) }
        : t,
    ),
  }));
}
const edit = () => {
  note(3, 11);
  s().setTrackSource(LEAD, VOICE);
  s().setTrackGain(LEAD, 0.77);
};
const saved = (scene: number, bank: number) => {
  const d = JSON.parse(P.exportProject());
  const t = d.composition.scenes[scene].banks[bank].tracks.find((x: { id: string }) => x.id === LEAD);
  return { note: t.steps[3].on && t.steps[3].pitch === 11, sound: t.source.id === 'user-instruments-test-test', level: t.gain === 0.77 };
};
const ALL = { note: true, sound: true, level: true };
const NONE = { note: false, sound: false, level: false };
const play = () => S.setState({ playing: true });
const land = () => {
  s().commitPendingScene(320);
  s().commitPendingBank(320);
  s().commitArrangementRow();
};
const songMode = (active: boolean) => S.setState((x) => ({ arrangement: { ...x.arrangement, active } }));

const diff = (a: unknown, b: unknown, at = ''): string[] => {
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
    return [...new Set([...Object.keys(x), ...Object.keys(y)])].flatMap((k) => diff(x[k], y[k], `${at}.${k}`));
  }
  return a === b ? [] : [`${at}: ${String(a)} -> ${String(b)}`];
};

beforeEach(() => {
  S.setState({ playing: false });
  if (s().workMode === 'perform') M.setWorkMode('edit');
  expect(P.importProject(song)).toBe(true);
  songMode(false);
  s().queueBank(1);
});

describe('EDIT keeps every edit', () => {
  const moves: [string, () => void][] = [
    ['save', () => {}],
    ['another pattern', () => s().queueBank(2)],
    ['an empty pattern', () => s().startBlankBank(7)],
    ['an empty pattern while playing', () => (play(), s().startBlankBank(7), land())],
    ['another scene', () => s().loadScene(1)],
    ['the song moves to the next pattern', () => (play(), s().engageArrangementTarget(0, 2), land())],
    ['the song moves to another scene', () => (play(), s().engageArrangementTarget(1, 0), land())],
    ['play in song mode', () => s().engageArrangementTarget(0, 0)],
    ['song mode on', () => s().setArrangementActive(true)],
    ['save, then play in song mode', () => (P.exportProject(), s().engageArrangementTarget(0, 0))],
    ['round the scenes and back', () => (s().loadScene(1), s().loadScene(0), s().queueBank(2))],
  ];
  it.each(moves)('%s', (_n, move) => {
    edit();
    move();
    expect(saved(0, 1)).toEqual(ALL);
  });

  it('keeps edits made while a swap is queued', () => {
    play();
    s().queueBank(2);
    edit();
    land();
    expect(saved(0, 1)).toEqual(ALL);
  });

  it('keeps edits made after the first scene print of a new song', () => {
    s().initProject();
    note(0, 1);
    s().snapScene(0);
    edit();
    expect(saved(0, 0)).toEqual(ALL);
  });

  it('keeps a new, never printed pattern when an empty one is clicked', () => {
    s().initProject();
    edit();
    s().startBlankBank(1);
    expect(s().banks[0]?.tracks.find((t) => t.id === LEAD)?.steps[3].pitch).toBe(11);
  });

  it('keeps a scene name through swaps and saves', () => {
    S.setState((x) => ({
      composition: { ...x.composition, scenes: x.composition.scenes.map((c, i) => (c && i === 0 ? { ...c, name: 'verse' } : c)) },
    }));
    s().loadScene(1);
    s().loadScene(0);
    s().snapScene(0);
    expect(JSON.parse(P.exportProject()).composition.scenes[0].name).toBe('verse');
  });

  it('does not bring a cleared pattern back', () => {
    s().clearBank(1);
    s().queueBank(2);
    expect(s().banks[1]).toBeNull();
  });

  it('playing the whole song changes nothing, row mutes included', () => {
    songMode(true);
    const before = D.normalizeForDirty(P.exportProject());
    play();
    for (const [c, r] of [[1, 1], [2, 2], [0, 0]]) {
      const row = s().arrangement.rows[r];
      s().setArrangementCursor(c, 0);
      s().engageArrangementTarget(row.scene, row.bank);
      land();
      expect(diff(JSON.parse(before), JSON.parse(D.normalizeForDirty(P.exportProject())))).toEqual([]);
    }
  });

  it('keeps Ghost off, whatever the file or a button says', () => {
    s().setSceneGraphEnabled(true);
    expect(s().sceneGraph.enabled).toBe(false);
    const d = JSON.parse(song);
    d.sceneGraph.enabled = true;
    P.importProject(JSON.stringify(d));
    expect(s().sceneGraph.enabled).toBe(false);
  });
});

describe('PERFORM keeps nothing', () => {
  const wreck = () => {
    edit();
    s().setDensity(0.9);
    S.setState({ bpm: 200, songTitle: 'x' });
    s().setReverb({ mix: 0.99 } as never);
  };

  it.each<[string, () => void]>([
    ['staying put', () => {}],
    ['another pattern', () => s().queueBank(2)],
    ['another scene', () => s().loadScene(1)],
    ['the song moving', () => (play(), s().engageArrangementTarget(1, 2), land())],
    ['an empty pattern', () => s().startBlankBank(7)],
  ])('saves and returns to the written song after %s', (_n, move) => {
    note(5, 4); // an edit made before performing stays
    const before = P.exportProject();
    M.setWorkMode('perform');
    s().setSceneGraphEnabled(true);
    expect(s().sceneGraph.enabled).toBe(true);
    wreck();
    move();
    expect(P.exportProject()).toBe(before);
    M.setWorkMode('edit');
    expect(s().sceneGraph.enabled).toBe(false);
    expect(P.exportProject()).toBe(before);
    expect(saved(0, 1)).toEqual(NONE);
  });

  it('a pattern and a scene come back as written', () => {
    M.setWorkMode('perform');
    note(3, 11);
    s().queueBank(2);
    s().queueBank(1);
    const lead = () => s().tracks.find((t) => t.id === LEAD)!;
    expect(lead().steps[3].on).toBe(false);
    s().setTrackGain(LEAD, 0.77);
    s().loadScene(1);
    s().loadScene(0);
    expect(lead().gain).not.toBe(0.77);
  });

  it('shift-click on a pattern keeps its notes and sounds', () => {
    M.setWorkMode('perform');
    edit();
    s().snapBank(1);
    s().loadScene(1);
    M.setWorkMode('edit');
    expect(saved(0, 1)).toEqual({ note: true, sound: true, level: false });
    expect(saved(0, 2)).toEqual(NONE);
  });

  it('shift-click on a scene keeps all of it', () => {
    M.setWorkMode('perform');
    edit();
    s().snapScene(0);
    s().loadScene(1);
    M.setWorkMode('edit');
    expect(saved(0, 1)).toEqual(ALL);
    expect(saved(1, 1)).toEqual(NONE);
  });

  it('stays where you are when you go back to edit', () => {
    M.setWorkMode('perform');
    s().loadScene(1);
    s().queueBank(2);
    M.setWorkMode('edit');
    expect([s().composition.activeScene, s().activeBank]).toEqual([1, 2]);
    expect(s().tracks.find((t) => t.id === LEAD)!.steps[0].pitch).toBe(3);
  });

  it('a file opened while performing becomes the written song', () => {
    M.setWorkMode('perform');
    P.importProject(song.replace(/"bpm": \d+/, '"bpm": 91'));
    S.setState({ bpm: 200 });
    M.setWorkMode('edit');
    expect(s().bpm).toBe(91);
  });

  it('switching songs in a set stores the written one', () => {
    s().snapSong(0);
    s().snapSong(1);
    s().loadSong(0);
    s().queueBank(1);
    M.setWorkMode('perform');
    edit();
    s().loadSong(1);
    const t = s().performance.songs[0]!.banks[1]!.tracks.find((x) => x.id === LEAD)!;
    expect(t.steps[3].on).toBe(false);
    expect(t.gain).not.toBe(0.77);
    M.setWorkMode('edit');
    expect(s().performance.activeSong).toBe(1);
  });
});
