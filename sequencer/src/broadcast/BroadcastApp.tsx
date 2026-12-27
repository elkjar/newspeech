// BROADCAST — autonomous set player over Sequence's engine. Phase 1 shell:
// boots the engine (same install order as App.tsx, minus editor-only
// pieces), loads a set from launch args / Finder open / drop, turns Ghost
// on and plays forever. The face is the stream window promoted to the whole
// app; the "65dos OS" desktop lands in Phase 2 (docs/broadcast-set.md).
import { useEffect, useMemo, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useSequencerStore } from '../state/store';
import { installDispatcher } from '../engine/dispatcher';
import { installParamPush } from '../engine/paramPush';
import { installLfoPush } from '../engine/lfoPush';
import { installSamplePreload } from '../engine/samplePreload';
import {
  bootEngine,
  startSamplesBoot,
  installNativeAudio,
  installMixRoutingPush,
  installBpmSync,
  installClockSync,
  installChordRevoice,
  installGlitchDice,
} from '../engine/boot';
import {
  installStreamPresence,
  installStreamSnapshot,
  installStreamInteractionEmit,
} from '../stream/streamBridge';
import { announceStreamPresence } from '../stream/streamEvents';
import { presetNativeDeviceName, setSafetyLimiter } from '../audio/nativeEngine';
import { setConfiguredUserSamplesDir } from '../instruments/userSamplesDir';
import { togglePlayback, panicKill } from '../audio/transport';
import { useBroadcast, loadAndStartSet, addToSet } from './setlist';
import { installGapConductor, scanInterstitials, signOffNow, useGap } from './gap';
import { installCards, scanCards } from './cards';
import { installGround, scanGround } from './ground';
import { installClipClock } from './clipClock';
import { installStationBoot, stationGo, cancelAutoGo, useStationBoot } from './boot';
import { mergeLaunchArgs, rememberLaunchArgs, requestStandbyOnce, useSettings } from './settings';
import { startGapPhase } from './gap';
import { Desktop } from './os/Desktop';
import { useLayout } from './os/layout';
import { installStreamState } from './os/streamState';
import { installDirector, directorKey } from './os/director';
import { relaunch } from '@tauri-apps/plugin-process';
import { seedDemo } from './os/demo';

const NATIVE = isTauri();

// Mirror console.* into the Rust log so unattended runs leave a trail
// (projectfs::js_log). Fire-and-forget; never throws into the caller.
if (NATIVE && !(window as { __nsLogMirror?: boolean }).__nsLogMirror) {
  (window as { __nsLogMirror?: boolean }).__nsLogMirror = true;
  const fmt = (args: unknown[]) =>
    args
      .map((a) => {
        if (a instanceof Error) return `${a.name}: ${a.message}`;
        if (typeof a === 'string') return a;
        try {
          return JSON.stringify(a);
        } catch {
          return String(a);
        }
      })
      .join(' ');
  for (const level of ['info', 'warn', 'error'] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      orig(...args);
      void invoke('js_log', { level, message: fmt(args) }).catch(() => {});
    };
  }
  window.addEventListener('error', (e) => {
    void invoke('js_log', { level: 'error', message: `uncaught: ${e.message} @ ${e.filename}:${e.lineno}` }).catch(() => {});
  });
  window.addEventListener('unhandledrejection', (e) => {
    void invoke('js_log', { level: 'error', message: `unhandled rejection: ${String(e.reason)}` }).catch(() => {});
  });
}

interface LaunchArgs {
  set: string[];
  samples: string | null;
  device: string | null;
  gapEvery: number | null;
  // Skip standby: the unattended box goes on air by itself (Login Item).
  autostart: boolean;
  noAutostart: boolean;
  // Sign off after N songs (a capture of known length). null = forever.
  songs: number | null;
  // Open with this song (name), then the pick mode takes over.
  first: string | null;
  // Ghost off for this run; not remembered.
  noGhost: boolean;
  // Dev: force every song to N bars.
  songBars: number | null;
}

function parseLaunchArgs(argv: string[]): LaunchArgs {
  const out: LaunchArgs = { set: [], samples: null, device: null, songBars: null, gapEvery: null, autostart: false, noAutostart: false, songs: null, first: null, noGhost: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i] ?? null;
    if (a === '--set') {
      const v = next();
      if (v) out.set.push(v);
    } else if (a.startsWith('--set=')) out.set.push(a.slice(6));
    else if (a === '--samples') out.samples = next();
    else if (a.startsWith('--samples=')) out.samples = a.slice(10);
    else if (a === '--device') out.device = next();
    else if (a.startsWith('--device=')) out.device = a.slice(9);
    else if (a === '--song-bars') out.songBars = Number(next()) || null;
    else if (a.startsWith('--song-bars=')) out.songBars = Number(a.slice(12)) || null;
    else if (a === '--autostart' || a === '--go') out.autostart = true;
    else if (a === '--no-autostart') out.noAutostart = true; // forget a remembered autostart
    else if (a === '--no-ghost') out.noGhost = true;
    else if (a === '--first') out.first = next() ?? null;
    else if (a.startsWith('--first=')) out.first = a.slice(8) || null;
    else if (a === '--songs') out.songs = Number(next()) || null;
    else if (a.startsWith('--songs=')) out.songs = Number(a.slice(8)) || null;
    else if (a === '--gap-every') out.gapEvery = Number(next()) || null;
    else if (a.startsWith('--gap-every=')) out.gapEvery = Number(a.slice(12)) || null;
    else if (!a.startsWith('-')) out.set.push(a); // bare path
  }
  return out;
}

// Engine wiring — mounted once launch args are known (samples dir and
// device must be seeded before the scan / device open). Same order as
// App.tsx so the two binaries behave identically.
function BroadcastEngine({ args }: { args: LaunchArgs }) {
  const bootDone = useSequencerStore((s) => s.bootDone);

  // Flags over the remembered settings — a bare double-click launch has no
  // argv and resumes last time's setup; flags override and are remembered.
  const cfg = useMemo(() => mergeLaunchArgs(args), [args]);
  useEffect(() => rememberLaunchArgs(args), [args]);
  useEffect(() => installStationBoot({ set: cfg.setPaths, samples: cfg.samplesDir, device: cfg.device, autostart: cfg.autostart }), [cfg]);
  useEffect(() => {
    if (NATIVE) document.body.classList.add('tauri-native');
    // On air is always a performance: Ghost may run and nothing is written back.
    useSequencerStore.setState({ workMode: 'perform' });
    return bootEngine({ initProject: false, controllers: false });
  }, []);
  useEffect(() => {
    if (cfg.samplesDir) setConfiguredUserSamplesDir(cfg.samplesDir);
    if (cfg.device) presetNativeDeviceName(cfg.device);
    useBroadcast.getState().setDevSongBars(args.songBars);
    useGap.setState({ devEvery: args.gapEvery, songLimit: cfg.songs });
    useBroadcast.setState({ firstPick: cfg.first, ghost: !args.noGhost });
    startSamplesBoot();
  }, [args, cfg]);
  // Interstitials + idents: the conductor owns occasional song ends; cards
  // run on their own clock. Both re-scan their sibling folders whenever the
  // set's paths change (launch, drops).
  useEffect(() => installGapConductor(), []);
  useEffect(() => installCards(() => useBroadcast.getState().setPaths), []);
  useEffect(() => installGround(), []);
  useEffect(() => installClipClock(), []);
  useEffect(() => {
    let last = '';
    const scan = () => {
      const paths = useBroadcast.getState().setPaths;
      const st = useSettings.getState();
      const key = [...paths, '|', st.interstitialsDir ?? '', st.cardsDir ?? ''].join('\n');
      if (key === last || (paths.length === 0 && !st.interstitialsDir && !st.cardsDir)) return;
      last = key;
      void scanInterstitials(paths, st.interstitialsDir);
      void scanCards(paths, st.cardsDir);
      void scanGround(paths);
    };
    scan();
    const a = useBroadcast.subscribe(scan);
    const b = useSettings.subscribe(scan);
    return () => {
      a();
      b();
    };
  }, []);
  useEffect(() => installStreamPresence(), []);
  useEffect(() => {
    // Same webview is both emitter and listener — announce so the presence
    // gate lets our own emits through (see streamEvents.ts).
    let cleanup: (() => void) | undefined;
    void announceStreamPresence().then((fn) => {
      cleanup = fn;
    });
    return () => cleanup?.();
  }, []);
  useEffect(() => installDispatcher(), []);
  useEffect(() => installChordRevoice(), []);
  useEffect(() => installBpmSync(), []);
  useEffect(() => installClockSync(), []);
  useEffect(() => installStreamSnapshot(), []);
  useEffect(() => installStreamInteractionEmit(), []);
  useEffect(() => installNativeAudio({ recorder: false }), []);
  // Brick-wall at the end of the chain, on before anything plays: a set of
  // files mastered at every level must never clip the stream.
  useEffect(() => {
    if (NATIVE) void setSafetyLimiter(true).catch((err) => console.warn('[broadcast] safety limiter:', err));
  }, []);
  useEffect(() => installMixRoutingPush(), []);
  useEffect(() => {
    if (!bootDone) return;
    return installParamPush();
  }, [bootDone]);
  useEffect(() => {
    if (!bootDone) return;
    return installLfoPush();
  }, [bootDone]);
  useEffect(() => installGlitchDice(), []);
  useEffect(() => {
    if (!bootDone) return;
    return installSamplePreload();
  }, [bootDone]);

  // Set sources: launch args, Finder open (buffered Rust-side), drops.
  useEffect(() => {
    if (!bootDone || !NATIVE) return;
    let disposed = false;
    const drain = async () => {
      try {
        const paths = await invoke<string[]>('take_pending_open_files');
        if (disposed || paths.length === 0) return;
        await addToSet(paths);
      } catch (err) {
        console.error('[broadcast] open-files drain failed:', err);
      }
    };
    if (cfg.setPaths.length) void loadAndStartSet(cfg.setPaths);
    const unlisten = listen('open-files-pending', () => void drain());
    void drain();
    return () => {
      disposed = true;
      void unlisten.then((u) => u());
    };
  }, [bootDone, cfg]);

  return null;
}

function useDropTarget(onPaths: (paths: string[]) => void) {
  useEffect(() => {
    const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes('Files');
    const onOver = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault();
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      void (async () => {
        // HTML5 drops carry no filesystem paths; the macOS drag pasteboard
        // still does at drop time (same trick as Sequence's song drop).
        try {
          const paths = await invoke<string[]>('drag_pasteboard_paths');
          if (paths.length) onPaths(paths);
        } catch (err) {
          console.warn('[broadcast] pasteboard lookup failed:', err);
        }
      })();
    };
    window.addEventListener('dragover', onOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('drop', onDrop);
    };
  }, [onPaths]);
}

const DEMO = new URLSearchParams(window.location.search).get('demo') === '1';

export function BroadcastApp() {
  const [args, setArgs] = useState<LaunchArgs | null>(null);
  const status = useBroadcast((s) => s.status);

  useEffect(() => {
    if (DEMO) {
      seedDemo();
      return;
    }
    // Collapse the desktop before the first paint settles — the station is
    // initializing until the first downbeat (boot.ts takes it from here).
    startGapPhase('boot', 1);
    void (async () => {
      let argv: string[] = [];
      if (NATIVE) {
        try {
          argv = await invoke<string[]>('launch_args');
        } catch (err) {
          console.warn('[broadcast] launch_args failed:', err);
        }
      }
      setArgs(parseLaunchArgs(argv));
    })();
  }, []);

  useEffect(() => (NATIVE ? installStreamState() : undefined), []);
  // The director cuts the picture between shots (os/director.ts) — on in the
  // demo too, so the shots can be seen without the engine.
  useEffect(() => installDirector(), []);

  useDropTarget((paths) => void addToSet(paths));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === '.' || e.code === 'Period')) {
        e.preventDefault();
        panicKill();
        return;
      }
      const typing = ['INPUT', 'SELECT', 'TEXTAREA'].includes((e.target as HTMLElement | null)?.tagName ?? '');
      // Cmd/Ctrl+E — end transmission: sign off now (Chris 2026-09-22: "is
      // there a way to exit a stream during a broadcast?"). A modifier so a
      // stray key on air can't do it.
      if ((e.metaKey || e.ctrlKey) && (e.key === 'e' || e.key === 'E') && !e.altKey) {
        e.preventDefault();
        if (signOffNow()) console.info('[broadcast] end transmission (Cmd+E)');
        return;
      }
      // d — hop the window to the next display (Rust re-fits it there: the
      // 4:3 picture on a CRT, 16:9 elsewhere). The frameless window has no
      // title bar and standby hides the menubar, so this is how it travels.
      if (e.key === 'd' && !e.metaKey && !e.ctrlKey && !e.altKey && NATIVE && !typing) {
        e.preventDefault();
        void import('@tauri-apps/api/event').then(({ emit }) => emit('broadcast:cycle-display'));
        return;
      }
      // f — fullscreen on the display the window is on (the CRT, or a
      // capture display). Not while typing in standby's fields.
      if (e.key === 'f' && !e.metaKey && !e.ctrlKey && !e.altKey && NATIVE && !typing) {
        e.preventDefault();
        void import('@tauri-apps/api/window').then(async ({ getCurrentWindow }) => {
          const w = getCurrentWindow();
          const full = await w.isFullscreen();
          await w.setFullscreen(!full);
          console.info(`[window] fullscreen=${!full}`);
        });
        return;
      }
      // Director: digits force a shot, `a` resumes the automatic cuts. On
      // air (or in the demo) only — standby's fields take digits.
      if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey && (DEMO || useStationBoot.getState().phase === 'onair') && directorKey(e.key)) {
        e.preventDefault();
        return;
      }
      // End of transmission: space / enter take the station back to the
      // start — a relaunch into standby, whatever autostart is remembered
      // (settings.ts requestStandbyOnce). The sign-off was a dead end
      // before (Chris 2026-09-22: "no way to restart the app from that point
      // … once the transmission ends I'd think you could go back to the start").
      if ((e.code === 'Space' || e.code === 'Enter') && useGap.getState().phase === 'off') {
        e.preventDefault();
        console.info('[broadcast] restart from sign-off → standby');
        requestStandbyOnce();
        if (NATIVE) void relaunch().catch((err) => console.warn('[broadcast] relaunch failed:', err));
        else window.location.reload();
        return;
      }
      if (e.code === 'Escape' && useStationBoot.getState().phase === 'standby') {
        e.preventDefault();
        if (useLayout.getState().arranging) useLayout.getState().setArranging(false);
        else cancelAutoGo();
        return;
      }
      if (e.code === 'Space') {
        // Arranging: space is not GO (a window title might have focus).
        if (useLayout.getState().arranging && useStationBoot.getState().phase === 'standby') return;
        if (useStationBoot.getState().phase === 'standby') {
          e.preventDefault();
          stationGo();
          return;
        }
        if (status === 'running' && useStationBoot.getState().phase === 'onair') {
          e.preventDefault();
          void togglePlayback();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [status]);

  return (
    <>
      <Desktop />
      {args && <BroadcastEngine args={args} />}
    </>
  );
}
