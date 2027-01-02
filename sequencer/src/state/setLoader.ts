// Set loading shared by BROADCAST (src/broadcast/setlist.ts) and, later, the
// PerformanceDialog "load folder…" path. File IO goes through the Rust
// commands; parsing stays in persist.ts.
import { invoke } from '@tauri-apps/api/core';
import { useSequencerStore, PERFORMANCE_SLOT_COUNT, type Song } from './store';
import {
  parseSeqset,
  parseSongFromSeq,
  parseGlobalFxFromSeq,
  resolveRelativePath,
  songNameFromFilename,
  dirOf,
  type SeqGlobalFx,
} from './persist';

// `seq` = a sequenced song Ghost plays live; `audio` = a finished record
// (wav/aif) BROADCAST plays through the engine as a one-shot — the mixes of
// a release, ruined prints, anything mastered. Same setlist, same picks,
// same gaps and cards between.
export type SetEntryKind = 'seq' | 'audio';

export interface SetEntry {
  path: string;
  name: string;
  kind: SetEntryKind;
}

const AUDIO_RE = /\.(wav|aif|aiff)$/i;
export function setEntryKind(path: string): SetEntryKind {
  return AUDIO_RE.test(path) ? 'audio' : 'seq';
}
function audioNameFromFilename(path: string): string {
  const base = path.split(/[/\\]/).pop() ?? path;
  return base.replace(AUDIO_RE, '');
}

// Expand dropped / launch paths (folders, .seq / audio files, .seqset files)
// into an ordered list of entries. A .seqset contributes its referenced songs
// in slot order (absolute path first, then relative to the set's folder).
// Folders are walked by the Rust side (a few levels deep), sorted.
export async function expandSetPaths(paths: string[]): Promise<SetEntry[]> {
  const out: SetEntry[] = [];
  const seen = new Set<string>();
  const push = (path: string, name?: string) => {
    if (seen.has(path)) return;
    seen.add(path);
    const kind = setEntryKind(path);
    out.push({ path, name: name ?? (kind === 'audio' ? audioNameFromFilename(path) : songNameFromFilename(path)), kind });
  };
  const plain: string[] = [];
  for (const p of paths) {
    if (/\.seqset$/i.test(p)) {
      try {
        const text = await invoke<string>('read_text_file', { path: p });
        const parsed = parseSeqset(text);
        if (parsed?.kind === 'refs') {
          const setDir = dirOf(p);
          for (const ref of parsed.refs) {
            if (!ref) continue;
            // Prefer the absolute path if it still exists; fall back to rel.
            let resolved = ref.path;
            try {
              await invoke<string>('read_text_file', { path: resolved });
            } catch {
              if (ref.rel) resolved = resolveRelativePath(setDir, ref.rel);
            }
            push(resolved, ref.name);
          }
        }
      } catch (err) {
        console.warn('[setLoader] seqset read failed:', p, err);
      }
      continue;
    }
    plain.push(p);
  }
  if (plain.length) {
    const files = await invoke<string[]>('list_seq_files', { paths: plain });
    for (const f of files) push(f);
  }
  return out;
}

// Read + parse one song. Null when the file is missing or not a .seq.
export async function readSongFile(entry: SetEntry): Promise<Song | null> {
  const r = await readSeqEntry(entry);
  return r ? r.song : null;
}

// Song + its FX block (master / reverb / delay / tape / glitch / saturation),
// kept apart: BROADCAST's set conductor applies the block itself at the swap,
// without the loop unit (see SeqGlobalFx).
export async function readSeqEntry(entry: SetEntry): Promise<{ song: Song; fx: SeqGlobalFx | null } | null> {
  if (entry.kind === 'audio') return null;
  let text: string;
  try {
    text = await invoke<string>('read_text_file', { path: entry.path });
  } catch (err) {
    console.warn('[setLoader] read failed:', entry.path, err);
    return null;
  }
  const song = parseSongFromSeq(text);
  if (!song) return null;
  return { song: { ...song, name: entry.name || song.name, fx: undefined }, fx: parseGlobalFxFromSeq(text) };
}

// Every voice id a song can trigger: live tracks, every bank, every scene's
// tracks and banks. Used to preload a staged song ahead of its swap and to
// skip songs that have no sample voices at all (external-MIDI-only songs are
// silent through the runner).
export function songVoiceIds(song: Song): string[] {
  const ids = new Set<string>();
  const take = (tracks: { source: { kind: string; id?: string } }[] | undefined) => {
    for (const t of tracks ?? []) {
      if (t.source.kind === 'voice' && typeof t.source.id === 'string') ids.add(t.source.id);
    }
  };
  take(song.tracks);
  for (const b of song.banks) if (b) take(b.tracks);
  for (const sc of song.scenes) {
    if (!sc) continue;
    take(sc.tracks);
    for (const b of sc.banks) if (b) take(b.tracks);
  }
  return [...ids];
}

// Load a .seqset as the performance: every referenced song is read fresh from
// disk (absolute path first, then relative to the set's folder, so the set
// survives folder moves), and the active song goes live. Shared by the
// Performance dialog, Finder open-with, and a set passed at launch. Returns
// the song files that couldn't be read, or an error when the set itself
// can't be read or parsed.
export async function loadSeqsetFile(
  setPath: string,
): Promise<{ ok: true; missing: string[] } | { ok: false; error: string }> {
  let text: string;
  try {
    text = await invoke<string>('read_text_file', { path: setPath });
  } catch (err) {
    return { ok: false, error: `could not read ${setPath}: ${String(err)}` };
  }
  const parsed = parseSeqset(text);
  if (!parsed) return { ok: false, error: 'could not parse this .seqset file' };
  const { replacePerformance } = useSequencerStore.getState();
  if (parsed.kind === 'embedded') {
    // Legacy set — songs hydrate from the file itself; saving it in the new
    // format extracts them to .seq files.
    replacePerformance(parsed.performance);
    return { ok: true, missing: [] };
  }
  const setDir = dirOf(setPath);
  const songs: (Song | null)[] = Array.from({ length: PERFORMANCE_SLOT_COUNT }, () => null);
  const songPaths: (string | null)[] = Array.from({ length: PERFORMANCE_SLOT_COUNT }, () => null);
  const missing: string[] = [];
  for (let i = 0; i < PERFORMANCE_SLOT_COUNT; i++) {
    const ref = parsed.refs[i];
    if (!ref) continue;
    let resolvedPath = ref.path;
    let songText: string | null = null;
    try {
      songText = await invoke<string>('read_text_file', { path: resolvedPath });
    } catch {
      if (ref.rel) {
        const alt = resolveRelativePath(setDir, ref.rel);
        try {
          songText = await invoke<string>('read_text_file', { path: alt });
          resolvedPath = alt;
        } catch {
          // stays missing
        }
      }
    }
    // Keep the reference either way — a temporarily-missing file (e.g.
    // un-synced folder) must survive a load→save round trip.
    // Beside the set is the better guess at where it will turn up: the absolute
    // path may be another machine's.
    if (songText === null && ref.rel) resolvedPath = resolveRelativePath(setDir, ref.rel);
    songPaths[i] = resolvedPath;
    if (songText === null) {
      missing.push(ref.path.split('/').pop() ?? ref.path);
      continue;
    }
    const song = parseSongFromSeq(songText);
    if (!song) {
      missing.push(ref.path.split('/').pop() ?? ref.path);
      continue;
    }
    songs[i] = { ...song, name: ref.name ?? song.name ?? songNameFromFilename(resolvedPath) };
  }
  replacePerformance({
    name: parsed.name,
    setPath,
    songs,
    songPaths,
    activeSong: parsed.activeSong !== null && songs[parsed.activeSong] ? parsed.activeSong : null,
    pendingSong: null,
    tailOutBarsRemaining: 0,
    tailOutBars: parsed.tailOutBars,
    autoAdvance: parsed.autoAdvance,
  });
  return { ok: true, missing };
}
