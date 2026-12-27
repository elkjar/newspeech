// Export the open song: the mix, a stem for each track and the FX returns, and
// a MIDI file for each part, all from one performance, faster than real time.
//
// exportWorker.ts plays the song and records it; render_song (render.rs) turns
// that into audio in a second process, so the open song isn't touched.

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useSequencerStore } from '../state/store';
import { exportProject, filenameSlug } from '../state/persist';
import { resolveUserSamplesDir } from '../instruments/userSamplesDir';
import { getConfiguredRecordingsDir } from '../audio/recorderConfig';
import { engineSampleRate } from '../audio/engineClock';
import type { ExportRequest, ExportRecording, WorkerReply } from './types';

// The slowest LFO setting takes about two minutes to go round.
const MAX_WAIT_SECS = 120;
// Share of the progress bar for the first half (playing), by rough time taken.
const PLAY_SHARE = 40;

export type ExportResult =
  | { ok: true; dir: string; audioFiles: number; midiFiles: number; secs: number; peakDb: number; missing: string[] }
  | { ok: false; reason: string };

function play(req: ExportRequest, onProgress: (pct: number) => void): Promise<ExportRecording> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./exportWorker.ts', import.meta.url), { type: 'module' });
    const finish = (fn: () => void) => {
      worker.terminate();
      fn();
    };
    worker.onmessage = (e: MessageEvent<WorkerReply>) => {
      const m = e.data;
      if (m.kind === 'progress') onProgress(m.pct);
      else if (m.kind === 'done') finish(() => resolve(m.recording));
      else finish(() => reject(new Error(m.reason)));
    };
    worker.onerror = (e) => finish(() => reject(new Error(e.message || 'the export could not start')));
    worker.postMessage(req);
  });
}

// To the second, so exports made one after another don't share a folder.
function timestamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export async function exportSong(onProgress: (pct: number) => void): Promise<ExportResult> {
  const s = useSequencerStore.getState();
  if (s.playing) return { ok: false, reason: 'stop the transport first' };
  if (s.arrangement.rows.length === 0) return { ok: false, reason: 'the song has no rows' };

  const root = getConfiguredRecordingsDir() ?? (await invoke<string>('get_recordings_dir'));
  const name = s.songTitle ? `_${filenameSlug(s.songTitle, '')}` : '';
  const dir = `${root.replace(/\/$/, '')}/${s.bpm}bpm_${timestamp()}${name}`;

  const samplesDir = await resolveUserSamplesDir();
  const ports = await invoke<{ outputs: string[] }>('midi_list_ports').catch(() => ({ outputs: [] }));
  const named = [s.tracks, ...s.banks.map((b) => b?.tracks ?? []), ...s.composition.scenes.flatMap((c) => c?.banks.map((b) => b?.tracks ?? []) ?? [])]
    .flat()
    .flatMap((t) => (t.midi.portName ? [t.midi.portName] : []));
  const rate = engineSampleRate();
  const recording = await play(
    {
      project: exportProject(),
      dir,
      sampleRate: rate >= 44_100 && rate <= 96_000 ? rate : 48_000,
      ghost: s.workMode === 'perform' && s.sceneGraph.enabled,
      kits: await invoke('list_sample_kits', { dir: samplesDir }),
      midiPorts: [...new Set([...ports.outputs, ...named])],
      localStorage: { ...localStorage },
      maxWaitSecs: MAX_WAIT_SECS,
    },
    (pct) => onProgress(Math.round((pct * PLAY_SHARE) / 100)),
  );

  const unlisten = await listen<number>('export:progress', (e) =>
    onProgress(PLAY_SHARE + Math.round((e.payload * (100 - PLAY_SHARE)) / 100)),
  );
  try {
    const audio = await invoke<{ files: number; secs: number; peakDb: number }>('render_song', { job: recording.job });
    for (const m of recording.midi) {
      await invoke('save_binary_file', { path: `${dir}/${m.name}`, contents: m.bytes });
    }
    return {
      ok: true,
      dir,
      audioFiles: audio.files,
      midiFiles: recording.midi.length,
      secs: audio.secs,
      peakDb: audio.peakDb,
      missing: recording.missing,
    };
  } finally {
    unlisten();
  }
}
