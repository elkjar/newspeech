// Saving the performance as a .seqset: back to the file it came from, or to a
// place the user picks when there is none yet or `as` asks for a copy.
import { invoke } from '@tauri-apps/api/core';
import { useSequencerStore, PERFORMANCE_SLOT_COUNT } from './store';
import { dirOf, exportPerformance, filenameSlug, songToSeqText } from './persist';
import { ensureWorkingSongSaved } from './songFileSync';

export const SEQSET_FILTER = [{ name: 'newspeech performance', extensions: ['seqset', 'json'] }];

// Existence probe via the read command — no dedicated stat IPC, and at
// most 8 small .seq reads behind an explicit save gesture.
async function fileExists(path: string): Promise<boolean> {
  try {
    await invoke<string>('read_text_file', { path });
    return true;
  } catch {
    return false;
  }
}

async function pickSetPath(current: string | null): Promise<string | null> {
  const { save } = await import('@tauri-apps/plugin-dialog');
  const { documentDir, join } = await import('@tauri-apps/api/path');
  const { name } = useSequencerStore.getState().performance;
  const defaultName = `${filenameSlug(name, 'newspeech-set')}.seqset`;
  let defaultPath = defaultName;
  try {
    defaultPath = await join(current ? dirOf(current) : await documentDir(), defaultName);
  } catch {
    // the bare name
  }
  return save({ defaultPath, filters: SEQSET_FILTER });
}

export async function saveSet(opts: { as?: boolean } = {}): Promise<void> {
  const store = () => useSequencerStore.getState();
  try {
    const current = store().performance.setPath ?? null;
    // Location first — legacy embedded slots extract to .seq files BESIDE the
    // set, so the folder has to be known before serializing.
    const path = opts.as || !current ? await pickSetPath(current) : current;
    if (!path) return;
    // The active song IS the live working state — flush it to its .seq
    // (save-as if unbound) so the set references what's audible now.
    const { activeSong, songs } = store().performance;
    if (activeSong !== null && songs[activeSong]) {
      const songPath = await ensureWorkingSongSaved();
      if (!songPath) return;
      store().setSongPath(activeSong, songPath);
    }
    // Extract path-less slots (embedded songs from a legacy .seqset, or
    // pre-reference sessions) into real files — one save fully migrates.
    const setDir = dirOf(path);
    const perf = store().performance;
    const extracted: string[] = [];
    for (let i = 0; i < PERFORMANCE_SLOT_COUNT; i++) {
      const song = perf.songs[i];
      if (!song || perf.songPaths[i]) continue;
      const base = filenameSlug(song.name, `song-${i + 1}`);
      let songPath = `${setDir}/${base}.seq`;
      for (let n = 2; await fileExists(songPath); n++) {
        songPath = `${setDir}/${base}-${n}.seq`;
      }
      await invoke('save_text_file', { path: songPath, contents: songToSeqText(song) });
      store().setSongPath(i, songPath);
      extracted.push(songPath.split('/').pop() ?? songPath);
    }
    await invoke('save_text_file', { path, contents: exportPerformance(path) });
    useSequencerStore.setState((s) => ({ performance: { ...s.performance, setPath: path } }));
    store().pushToast({
      kind: 'success',
      text: extracted.length ? `set saved · extracted ${extracted.join(' · ')}` : 'set saved',
      revealPath: setDir,
    });
  } catch (err) {
    console.error('[performance] save seqset failed:', err);
    store().pushToast({ kind: 'error', text: `set save failed · ${String(err)}` });
  }
}
