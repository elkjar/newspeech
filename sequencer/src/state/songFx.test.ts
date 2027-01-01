import { beforeAll, beforeEach, expect, it, vi } from 'vitest';

// A song in a set plays with the effects its own .seq saved, and a save while
// the set is open writes those same effects back.
const files = new Map<string, string>();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, a: { path?: string }) => {
    if (cmd !== 'read_text_file') return null;
    if (!files.has(a.path!)) throw new Error('no file');
    return files.get(a.path!);
  },
  isTauri: () => false,
  convertFileSrc: (p: string) => p,
}));
vi.mock('../audio/engineClock', async (real) => ({
  ...(await real<typeof import('../audio/engineClock')>()),
  framesNow: () => 1e6,
  engineSampleRate: () => 48000,
}));
vi.useFakeTimers();
const mem = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
});
vi.stubGlobal('requestAnimationFrame', () => 0);
vi.stubGlobal('cancelAnimationFrame', () => {});

let S: typeof import('./store')['useSequencerStore'];
let P: typeof import('./persist');
let M: typeof import('./workMode');
let D: typeof import('./document');
let L: typeof import('./setLoader');
let loops: typeof import('../audio/loops');
let noise: typeof import('../audio/noise');
const s = () => S.getState();

const FX = ['tape', 'glitch', 'reverb', 'delay', 'saturation', 'master', 'channelStrips', 'loop', 'noise'] as const;
const fxOf = (text: string) => {
  const d = JSON.parse(text);
  return Object.fromEntries(FX.map((k) => [k, d[k]]));
};
const now = () => fxOf(P.exportProject());

// Two songs that differ in every effects block.
let a = '';
let b = '';
const setFile = (active: number) =>
  JSON.stringify({
    version: 3, name: 'test', activeSong: active, tailOutBars: 1, autoAdvance: true,
    songRefs: [{ path: '/a.seq', name: 'a' }, { path: '/b.seq', name: 'b' }, null, null, null, null, null, null],
  });

beforeAll(async () => {
  S = (await import('./store')).useSequencerStore;
  P = await import('./persist');
  M = await import('./workMode');
  D = await import('./document');
  L = await import('./setLoader');
  loops = await import('../audio/loops');
  noise = await import('../audio/noise');
  const { installSongDocBinding } = await import('./songFileSync');
  installSongDocBinding();
  const { defaultChannelStrip } = await import('../audio/channelStrip');
  const make = (n: number) => {
    s().initProject();
    s().setTape({ mix: n });
    s().setGlitch({ chance: n });
    s().setReverb({ size: n, mix: n });
    s().setDelay({ feedback: n });
    s().setSaturation({ preDrive: n });
    s().setMaster({ trim: n, comp: n });
    s().setChannelStrips({ [`t${Math.round(n * 10)}`]: defaultChannelStrip() });
    loops.applyLoopSettings({ size: n });
    noise.applyNoiseSettings({ cutoff: n });
    return P.exportProject();
  };
  a = make(0.9);
  b = make(0.2);
  files.set('/a.seq', a);
  files.set('/b.seq', b);
  for (const k of FX) expect(fxOf(a)[k], k).not.toEqual(fxOf(b)[k]);
});

beforeEach(async () => {
  loops.stopLoop();
  S.setState({ playing: false });
  if (s().workMode === 'perform') M.setWorkMode('edit');
  s().initProject();
  files.set('/set.seqset', setFile(0));
  expect(await L.loadSeqsetFile('/set.seqset')).toEqual({ ok: true, missing: [] });
});

const walkTo = (i: number) => {
  S.setState({ playing: true });
  s().queueSongAuto(i);
  s().commitPendingSong(640);
};

it('loads the first song of a set with its effects', () => {
  expect(now()).toEqual(fxOf(a));
  expect(D.computeDocDirtyNow()).toBe(false);
});

it.each(['edit', 'perform'] as const)('moves the effects with the song, by hand and walking (%s)', (mode) => {
  M.setWorkMode(mode);
  const swaps = s().songSwaps;
  s().loadSong(1);
  expect(now()).toEqual(fxOf(b));
  expect(s().reverb.size).toBe(0.2); // heard, not only saved
  expect(D.computeDocDirtyNow()).toBe(false);
  walkTo(0);
  expect(now()).toEqual(fxOf(a));
  expect(s().reverb.size).toBe(0.9);
  expect(D.computeDocDirtyNow()).toBe(false);
  expect(s().songSwaps).toBe(swaps + 2);
});

it('keeps an edit to a song’s effects when you leave it and come back', () => {
  s().setReverb({ size: 0.55 });
  loops.applyLoopSettings({ size: 0.44 });
  s().loadSong(1);
  s().loadSong(0);
  expect(now()).toEqual({ ...fxOf(a), reverb: { ...fxOf(a).reverb, size: 0.55 }, loop: { ...fxOf(a).loop, size: 0.44 } });
});

it('does not keep what was ridden while performing', () => {
  M.setWorkMode('perform');
  s().setReverb({ size: 0.55 });
  s().loadSong(1);
  s().loadSong(0);
  expect(now()).toEqual(fxOf(a));
});

it('does not retune a held loop, but saves the song’s own settings', () => {
  loops.noteBarBoundary(900_000, 96_000);
  expect(loops.captureBars(1)).toBe(true);
  s().loadSong(1);
  expect(loops.loopParamValues().size).toBe(0.9);
  expect(now().loop).toEqual(fxOf(b).loop);
  loops.stopLoop();
  expect(loops.loopParamValues().size).toBe(0.2);
});

it('leaves the rig alone', () => {
  const rig = { nativeMix: s().nativeMix, liveMasterOff: s().liveMasterOff };
  s().loadSong(1);
  expect({ nativeMix: s().nativeMix, liveMasterOff: s().liveMasterOff }).toEqual(rig);
});

it('plays old sets, which stored no effects, through what is loaded', async () => {
  const song = { ...P.parseSongFromSeq(b)!, fx: undefined };
  files.set('/old.seqset', JSON.stringify({ version: 2, songs: [song], activeSong: 0, tailOutBars: 2 }));
  expect((await L.loadSeqsetFile('/old.seqset')).ok).toBe(true);
  expect(s().performance.songs[0]?.fx).toBeUndefined();
  expect(now()).toEqual(fxOf(a));
});
