import { beforeAll, expect, it, vi } from 'vitest';

// Every song in a set saves to its own .seq, the one the set opens on included.
const files = new Map<string, string>();
const dialogs: string[] = [];
let pick: string | null = null;
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, a: { path?: string; contents?: string }) => {
    if (cmd === 'read_text_file') {
      if (!files.has(a.path!)) throw new Error('no file');
      return files.get(a.path!);
    }
    if (cmd === 'save_text_file') files.set(a.path!, a.contents!);
    return null;
  },
  isTauri: () => true,
  convertFileSrc: (p: string) => p,
}));
vi.mock('@tauri-apps/plugin-dialog', () => ({
  save: async () => {
    dialogs.push('save');
    return pick;
  },
  open: async () => null,
}));
vi.mock('@tauri-apps/api/path', () => ({
  documentDir: async () => '/docs',
  dirname: async (p: string) => p.slice(0, p.lastIndexOf('/')),
  join: async (...p: string[]) => p.join('/'),
}));
vi.useFakeTimers();
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('requestAnimationFrame', () => 0);
vi.stubGlobal('cancelAnimationFrame', () => {});
vi.stubGlobal('addEventListener', () => {});
vi.stubGlobal('window', globalThis);

let S: typeof import('./store')['useSequencerStore'];
let L: typeof import('./setLoader');
let T: typeof import('../components/Transport');
let V: typeof import('./setSave');
let F: typeof import('./songFileSync');
const s = () => S.getState();
const bpm = (path: string) => JSON.parse(files.get(path)!).bpm;
const openSet = async (activeSong: number | null) => {
  files.set('/set.seqset', JSON.stringify({
    version: 3, name: 'test', activeSong, tailOutBars: 0,
    songRefs: [{ path: '/a.seq', name: 'a' }, { path: '/b.seq', name: 'b' }, null, null, null, null, null, null],
  }));
  expect((await L.loadSeqsetFile('/set.seqset')).ok).toBe(true);
};

beforeAll(async () => {
  S = (await import('./store')).useSequencerStore;
  L = await import('./setLoader');
  T = await import('../components/Transport');
  F = await import('./songFileSync');
  V = await import('./setSave');
  const { exportProject } = await import('./persist');
  files.set('/a.seq', exportProject());
  files.set('/b.seq', exportProject());
  F.installSongDocBinding();
});

it.each([0, 1, null])('a set that opens on song %s saves it to its own file, no dialog', async (active) => {
  // Twice: reopening a set on the same song binds too.
  for (const tempo of [90, 91]) {
    await openSet(active);
    const path = active === 1 ? '/b.seq' : '/a.seq';
    expect(s().docPath).toBe(path);
    S.setState({ bpm: tempo });
    await T.saveProject();
    expect(bpm(path)).toBe(tempo);
  }
  expect(dialogs).toEqual([]);
});

it('a song switched to inside the set saves to its own file', async () => {
  await openSet(0);
  F.switchToSong(1);
  expect(s().docPath).toBe('/b.seq');
  S.setState({ bpm: 133 });
  await T.saveProject();
  expect(bpm('/b.seq')).toBe(133);
  expect(bpm('/a.seq')).not.toBe(133);
});

it('reordering the set keeps the open song on its file', async () => {
  await openSet(0);
  S.setState({ bpm: 77, docDirty: true });
  s().moveSong(0, 1);
  expect(s().performance.activeSong).toBe(1);
  expect(s().docPath).toBe('/a.seq');
  expect(s().docDirty).toBe(true);
});

const setFile = (path = '/set.seqset') => JSON.parse(files.get(path)!);

it('a set saves to the file it was opened from, its open song too', async () => {
  dialogs.length = 0;
  await openSet(0);
  s().setPerformanceTailOutBars(5);
  S.setState({ bpm: 101, docDirty: true });
  await V.saveSet();
  expect(dialogs).toEqual([]);
  expect(setFile().tailOutBars).toBe(5);
  expect(setFile()).not.toHaveProperty('setPath');
  expect(bpm('/a.seq')).toBe(101);
});

it('a copy, or a set with no file yet, asks where; later saves go there', async () => {
  dialogs.length = 0;
  await openSet(0);
  pick = '/copy.seqset';
  const before = files.get('/set.seqset');
  await V.saveSet({ as: true });
  s().setPerformanceTailOutBars(7);
  await V.saveSet();
  expect(dialogs).toEqual(['save']);
  expect(setFile('/copy.seqset').tailOutBars).toBe(7);
  expect(files.get('/set.seqset')).toBe(before);
  s().initProject();
  pick = null;
  await V.saveSet();
  expect(dialogs).toEqual(['save', 'save']);
});

it('saving keeps a song whose file was not found', async () => {
  const b = files.get('/b.seq')!;
  files.delete('/b.seq');
  await openSet(0);
  expect(s().performance.songs[1]).toBeNull();
  await V.saveSet();
  files.set('/b.seq', b);
  expect(setFile().songRefs[1].path).toBe('/b.seq');
  // An imported song goes to a free slot, not over the missing one.
  files.delete('/b.seq');
  await L.loadSeqsetFile('/set.seqset');
  expect(s().importSong(s().performance.songs[0]!, '/c.seq')).toBe(2);
  files.set('/b.seq', b);
});
