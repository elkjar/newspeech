import { beforeAll, beforeEach, expect, it, vi } from 'vitest';

// Opening a song or a set puts the synths on its patches; a song change while
// playing sends only what differs.
let ports: string[] = [];
const sent: string[] = [];
const files = new Map<string, string>();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, a: { path?: string; portName?: string; bytes?: number[] }) => {
    if (cmd === 'midi_list_ports') return { inputs: [], outputs: ports };
    if (cmd === 'midi_send') sent.push(`${a.portName}:${a.bytes!.join(' ')}`);
    if (cmd === 'read_text_file') return files.get(a.path!);
    return null;
  },
  isTauri: () => true,
  convertFileSrc: (p: string) => p,
}));
vi.useFakeTimers();
vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
vi.stubGlobal('requestAnimationFrame', () => 0);
vi.stubGlobal('cancelAnimationFrame', () => {});
vi.stubGlobal('addEventListener', () => {});
vi.stubGlobal('window', globalThis);

let S: typeof import('./store')['useSequencerStore'];
let P: typeof import('./persist');
let L: typeof import('./setLoader');
const s = () => S.getState();
const MOPHO = 'Express  128 Port 6';
const take = () => sent.splice(0);
const plug = async (...names: string[]) => {
  ports = names;
  await vi.advanceTimersByTimeAsync(3000);
};
// Bank LSB 0 then the program, on channel 7.
const patch = (program: number) => [`${MOPHO}:182 32 0`, `${MOPHO}:198 ${program}`];

const song = (program: number | null, bankLSB: number | null = program === null ? null : 0) => {
  const d = JSON.parse(files.get('blank')!);
  const each = (tracks: { id: string; source: unknown; midi: object }[]) => {
    for (const t of tracks) {
      if (t.id !== 't10') continue;
      t.source = { kind: 'instrument', id: 'mopho' };
      t.midi = { ...t.midi, channel: 6, portName: MOPHO, program, bankLSB, bankMSB: null };
    }
  };
  each(d.tracks);
  for (const b of d.banks) if (b) each(b.tracks);
  for (const sc of d.composition.scenes) {
    if (!sc) continue;
    each(sc.tracks);
    for (const b of sc.banks) if (b) each(b.tracks);
  }
  return JSON.stringify(d);
};

beforeAll(async () => {
  S = (await import('./store')).useSequencerStore;
  P = await import('./persist');
  L = await import('./setLoader');
  const { installSongPatches } = await import('../engine/boot');
  const { initMIDIOut } = await import('../audio/midiOut');
  s().initProject();
  files.set('blank', P.exportProject());
  files.set('/a', song(19));
  files.set('/a2', song(19));
  files.set('/b', song(4));
  files.set('/none', song(null));
  files.set('/set', JSON.stringify({
    version: 3, activeSong: 0, tailOutBars: 1,
    songRefs: ['/a', '/a2', '/b', '/none', null, null, null, null].map((path) => path && { path }),
  }));
  installSongPatches();
  await initMIDIOut();
});

beforeEach(async () => {
  S.setState({ playing: false, midiOutDeviceId: null });
  s().initProject();
  await plug(MOPHO, 'OTHER');
  take();
});

it('sends on opening a song and a set, every time', async () => {
  for (let i = 0; i < 2; i++) {
    P.importProject(files.get('/a')!);
    expect(take()).toEqual(patch(19));
    await L.loadSeqsetFile('/set');
    expect(take()).toEqual(patch(19));
  }
});

it('sends on a song change: always when stopped, only changes when playing', async () => {
  await L.loadSeqsetFile('/set');
  take();
  s().loadSong(1);
  expect(take()).toEqual(patch(19));
  const walkTo = (i: number) => {
    s().queueSongAuto(i);
    expect(take()).toEqual([]); // not while the old song rings out
    s().commitPendingSong(640);
  };
  S.setState({ playing: true });
  walkTo(0);
  expect(take()).toEqual([]);
  walkTo(2);
  expect(take()).toEqual(patch(4));
  walkTo(3);
  expect(take()).toEqual([]);
  walkTo(0);
  expect(take()).toEqual(patch(19));
});

it('waits for a port that is not there, and never uses another one', async () => {
  await plug('OTHER');
  S.setState({ midiOutDeviceId: 'OTHER' });
  P.importProject(files.get('/a')!);
  S.setState({ midiOutDeviceId: 'OTHER' });
  s().fireAllProgramChanges();
  expect(take()).toEqual([]);
  await plug(MOPHO, 'OTHER');
  expect(take()).toEqual(patch(19));
  await plug(MOPHO);
  expect(take()).toEqual([]);
  await plug('OTHER');
  await plug(MOPHO, 'OTHER');
  expect(take()).toEqual(patch(19)); // back after a replug
});
