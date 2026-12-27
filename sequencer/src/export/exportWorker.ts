// Plays a song on a pretend clock and records what it would have sent to the
// audio engine and to MIDI, as fast as the code runs.
//
// This is a Web Worker so that it gets its own copy of every module: its own
// store, scheduler, dice and LFO clock, separate from the song that is open.
// The app's code runs unchanged; only what it stands on is replaced here,
// before any of it is loaded: the clock, the timers, localStorage and the
// bridge to the native side. src-tauri/src/render.rs turns the recording into
// audio. tools/seq-render does the same outside the app.

import type { ExportRequest, ExportRecording, WorkerReply } from './types';

const g = globalThis as unknown as Record<string, unknown> & typeof globalThis;

// A real turn of the event loop between pretend timers, so promises settle in
// the order they would have. A message is the fastest one there is.
const channel = new MessageChannel();
const waiting: (() => void)[] = [];
channel.port1.onmessage = () => waiting.shift()?.();
const breathe = () =>
  new Promise<void>((resolve) => {
    waiting.push(resolve);
    channel.port2.postMessage(0);
  });

let nowMs = 0;
interface Timer {
  at: number;
  fn: () => void;
  every: number | null;
}
const timers = new Map<number, Timer>();
let nextTimer = 1;
function addTimer(fn: () => void, ms = 0, every: number | null = null): number {
  timers.set(nextTimer, { at: nowMs + Math.max(ms, 0), fn, every });
  return nextTimer++;
}

async function advance(toMs: number, stop?: () => boolean): Promise<void> {
  for (;;) {
    let key = -1;
    let due: Timer | null = null;
    for (const [k, t] of timers) {
      if (t.at <= toMs && (!due || t.at < due.at)) {
        key = k;
        due = t;
      }
    }
    if (!due) break;
    nowMs = Math.max(nowMs, due.at);
    if (due.every === null) timers.delete(key);
    else due.at += due.every;
    due.fn();
    await breathe();
    if (stop?.()) return;
  }
  nowMs = toMs;
}

// Wait for something that finishes in real time (a module loading, a chain of
// promises) while the pretend clock stands still. Zero-delay timers still run.
async function settle<T>(p: Promise<T>): Promise<T> {
  let done = false;
  void p.then(
    () => (done = true),
    () => (done = true),
  );
  while (!done) {
    for (const [k, t] of [...timers]) {
      if (t.every === null && t.at <= nowMs) {
        timers.delete(k);
        t.fn();
      }
    }
    await breathe();
  }
  return p;
}

function installPretendWorld(req: ExportRequest, commands: string[], midi: ExportRecording['midi']) {
  const { sampleRate } = req;
  const frame = () => Math.round((nowMs * sampleRate) / 1000);
  const stored = new Map(Object.entries(req.localStorage));
  Object.defineProperty(g, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => void stored.set(k, String(v)),
      removeItem: (k: string) => void stored.delete(k),
    },
  });
  Object.defineProperty(performance, 'now', { configurable: true, value: () => nowMs });
  const setTimer = (fn: () => void, ms?: number) => addTimer(fn, ms);
  const setRepeating = (fn: () => void, ms = 0) => addTimer(fn, ms, Math.max(ms, 1));
  const clear = (id: number) => void timers.delete(id);
  Object.assign(g, {
    window: g,
    setTimeout: setTimer,
    setInterval: setRepeating,
    clearTimeout: clear,
    clearInterval: clear,
    requestAnimationFrame: (fn: (t: number) => void) => addTimer(() => fn(nowMs), 16),
    cancelAnimationFrame: clear,
    isTauri: true,
  });

  // Every port a track names, so a synth that isn't plugged in still gets its
  // part written.
  const ports = new Set(req.midiPorts);
  const answers: Record<string, (args: Record<string, unknown>) => unknown> = {
    get_user_samples_dir: () => 'library',
    list_sample_kits: () => req.kits,
    midi_list_ports: () => ({ inputs: [], outputs: [...ports] }),
    audio_engine_time: () => ({ frames: frame(), sampleRate }),
    audio_status: () => ({ channels: 2, sample_rate: sampleRate }),
    save_binary_file: (a) => {
      const path = String(a.path);
      midi.push({ name: path.slice(path.lastIndexOf('/') + 1), bytes: a.contents as number[] });
      return null;
    },
  };
  const invoke = async (cmd: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    const answer = answers[cmd];
    if (answer) return answer(args);
    if (cmd.startsWith('audio_')) {
      commands.push(JSON.stringify({ f: frame(), cmd, args }));
      return cmd.startsWith('audio_load')
        ? { path: args.path, frames: 0, sample_rate: sampleRate, channels: 2, duration_secs: 0 }
        : null;
    }
    if (cmd.startsWith('midi_') || cmd.startsWith('plugin:event|')) return null;
    throw new Error(`not available in an export: ${cmd}`);
  };
  g.__TAURI_INTERNALS__ = {
    invoke,
    transformCallback: () => 0,
    unregisterCallback: () => {},
    convertFileSrc: (p: string) => p,
  };
}

async function record(req: ExportRequest): Promise<ExportRecording> {
  const commands: string[] = [];
  const midi: ExportRecording['midi'] = [];
  installPretendWorld(req, commands, midi);

  const [
    { useSequencerStore },
    { importProject },
    { feedEngineTime, engineTimeToPerfMs },
    { togglePlayback },
    { peekPendingRecordStartFrame },
    { beginMidiCapture, endMidiCapture },
    { samplePlayer },
    { scanAndLoadUserSamples },
    { installDispatcher },
    { installParamPush },
    { installLfoPush },
    boot,
    { initGhost },
    { initMIDIOut },
    { songTrackFiles, songVoices },
  ] = await Promise.all([
    import('../state/store'),
    import('../state/persist'),
    import('../audio/engineClock'),
    import('../audio/transport'),
    import('../audio/nativeRecorder'),
    import('../audio/midiCapture'),
    import('../audio/samplePlayer'),
    import('../instruments/userSamplesDir'),
    import('../engine/dispatcher'),
    import('../engine/paramPush'),
    import('../engine/lfoPush'),
    import('../engine/boot'),
    import('../ghost/ghost'),
    import('../audio/midiOut'),
    import('./songTracks'),
  ]);
  const get = useSequencerStore.getState;

  initGhost();
  feedEngineTime(0, req.sampleRate);
  await settle(scanAndLoadUserSamples());
  get().setBootDone(true);
  // Play the song, never edit it: in perform mode nothing the run does is
  // printed into a pattern. Ghost follows the switch in the open song.
  useSequencerStore.setState({ workMode: 'perform' });
  if (!importProject(req.project)) throw new Error('the song could not be read');
  useSequencerStore.setState({
    armed: false,
    clickIn: false,
    syncSource: 'internal',
    arrangementRange: null,
    // Always one stereo pair, however the outputs are routed on stage.
    nativeMix: { ...get().nativeMix, multiOut: false },
    // Tracks with no port of their own.
    midiOutDeviceId: get().midiOutDeviceId ?? 'midi',
  });
  get().setArrangementLoop(false);
  get().setArrangementActive(true);
  get().setSceneGraphEnabled(req.ghost);
  await settle(initMIDIOut());

  const song = get();
  const missing: string[] = [];
  for (const [voice, written] of songVoices(song)) {
    const r = await settle(samplePlayer.preloadNativeForVoice(voice));
    if (!r.loaded && written) missing.push(voice);
  }
  const files = songTrackFiles(song);

  boot.installMixRoutingPush();
  boot.installBpmSync();
  installParamPush();
  installLfoPush();
  installDispatcher();
  boot.installChordRevoice();
  boot.installGlitchDice();

  // The LFOs run free in the app, so where they are when play is pressed is
  // different every time. Start each export somewhere else in their cycle.
  await advance(200 + Math.random() * req.maxWaitSecs * 1000);

  const sampleMidi = new Map(files.filter((f) => f.sample).map((f) => [f.id, f]));
  let startFrame = 0;
  // As a stems take does: open the MIDI files on the play edge, at the downbeat.
  const unsubscribe = useSequencerStore.subscribe((s) => {
    if (!s.playing) return;
    unsubscribe();
    startFrame = peekPendingRecordStartFrame();
    beginMidiCapture('', engineTimeToPerfMs(startFrame / req.sampleRate), sampleMidi);
  });
  await settle(togglePlayback());
  if (!get().playing) throw new Error('the song did not start');

  const bars = get().arrangement.rows.reduce((n, r) => n + Math.max(1, Math.floor(r.bars)), 0);
  const songMs = (bars * 240_000) / get().bpm;
  const endMs = (startFrame * 1000) / req.sampleRate + songMs;
  let lastPct = -1;
  await advance(endMs + 5000, () => {
    const pct = Math.min(100, Math.floor((100 * (nowMs - endMs + songMs)) / songMs));
    if (pct !== lastPct) {
      lastPct = pct;
      reply({ kind: 'progress', pct });
    }
    return !get().playing;
  });
  if (get().playing) throw new Error('the song did not reach its end');
  await advance(Math.max(nowMs, endMs));
  await settle(endMidiCapture());

  const header = {
    dir: req.dir,
    sampleRate: req.sampleRate,
    startFrame,
    stopFrame: Math.round((endMs * req.sampleRate) / 1000),
    tracks: files.filter((f) => f.sample).map(({ id, base }) => ({ id, base })),
  };
  return { job: [JSON.stringify(header), ...commands].join('\n'), midi, missing, bars };
}

function reply(m: WorkerReply): void {
  (self as unknown as { postMessage(m: WorkerReply): void }).postMessage(m);
}

self.onmessage = (e: MessageEvent<ExportRequest>) => {
  record(e.data).then(
    (recording) => reply({ kind: 'done', recording }),
    (err) => reply({ kind: 'error', reason: err instanceof Error ? err.message : String(err) }),
  );
};
