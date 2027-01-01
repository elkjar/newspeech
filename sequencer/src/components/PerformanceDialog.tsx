import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  useSequencerStore,
  PERFORMANCE_SLOT_COUNT,
  type Song,
} from '../state/store';
import {
  exportPerformance,
  filenameSlug,
  parseSongFromSeq,
  songToSeqText,
  songNameFromFilename,
  dirOf,
} from '../state/persist';
import { ensureWorkingSongSaved, switchToSong } from '../state/songFileSync';
import { NOTE_NAMES } from '../audio/scale';
import { loadSeqsetFile } from '../state/setLoader';
import {
  FullScreenDialog,
  DialogColumns,
  DialogSection,
  DialogNote,
  DialogKeys,
  actionClass,
  toggleClass,
} from './FullScreenDialog';

// Performance dialog — full-screen authoring + live-trigger surface for the
// outermost layer of the hierarchy (scene → composition/song →
// performance). Songs are slotted here; clicking one during playback
// queues a tail-out swap, while shift-click snaps the live state into
// the slot (save-first gated — every slot is backed by a .seq on disk).
// A .seqset persists REFERENCES to those files, so songs resolve fresh
// from disk on set load; legacy embedded sets still parse and extract
// their songs to files on the next save.
//
// Layout: the songs on the left as one column in running order (the order
// "walk the set" plays them), the set's own settings on the right.

type PerformanceDialogProps = {
  open: boolean;
  onClose: () => void;
};

// .seqcomp accepted on import for back-compat with the short-lived
// 2026-05-24 intermediate naming; save always writes .seq going forward.
const SONG_FILTER = [{ name: 'newspeech song', extensions: ['seq', 'seqcomp', 'json'] }];
const SEQSET_FILTER = [{ name: 'newspeech performance', extensions: ['seqset', 'json'] }];

function songSummary(s: Song): string {
  const root = NOTE_NAMES[((s.rootNote % 12) + 12) % 12];
  return `${Math.round(s.bpm)} bpm · ${root} ${s.scale}`;
}

// Derive a song title from an imported .seq file path/name: drop any
// directory prefix and the known extension. Handles both the Tauri full
// path (forward + back slashes) and a bare web filename.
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

function SongSlotRow({
  i,
  song,
  path,
  playing,
  isActive,
  isPending,
  isTailingOut,
  isDragging,
  isDragOver,
  draggable,
  onClick,
  onShiftClick,
  onCmdClick,
  onRename,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
}: {
  i: number;
  song: Song | null;
  path: string | null;
  playing: boolean;
  isActive: boolean;
  isPending: boolean;
  isTailingOut: boolean;
  isDragging: boolean;
  isDragOver: boolean;
  draggable: boolean;
  onClick: () => void;
  onShiftClick: () => void;
  onCmdClick: () => void;
  onRename: (name: string) => void;
  onDragStart: (e: React.DragEvent) => void;
  onDragEnd: () => void;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: () => void;
  onDrop: (e: React.DragEvent) => void;
}) {
  const handleClick = (e: React.MouseEvent) => {
    if (e.metaKey || e.ctrlKey) {
      onCmdClick();
      return;
    }
    if (e.shiftKey) {
      onShiftClick();
      return;
    }
    onClick();
  };
  const filled = !!song;
  // A reference whose .seq didn't resolve at set load — the slot keeps the
  // path (it round-trips on the next save) but can't play.
  const missing = !song && !!path;
  const stateLabel = isActive
    ? isTailingOut
      ? 'ending…'
      : playing
        ? 'playing'
        : 'current'
    : isPending
      ? 'queued'
      : filled
        ? 'loaded'
        : missing
          ? 'missing'
          : 'empty';
  return (
    <div
      role="button"
      tabIndex={0}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onClick={handleClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleClick(e as unknown as React.MouseEvent);
        }
      }}
      title={
        filled
          ? `${path ?? ''}\nclick to load · shift-click to overwrite · cmd-click to clear · drag to reorder`.trim()
          : missing
            ? `${path} — file not found at set load · cmd-click to clear`
            : `shift-click to snap current state into this slot`
      }
      style={{ opacity: isDragging ? 0.3 : 1 }}
      className={[
        'flex-1 min-h-[52px] max-h-[112px] px-5 border transition-colors flex items-center gap-6 cursor-pointer select-none',
        isDragOver
          ? 'border-white bg-white/15 text-white'
          : isActive
            ? 'border-white bg-white/10 text-white'
            : isPending
              ? 'border-white text-white animate-pulse'
              : filled
                ? 'border-white/25 text-white/90 hover:border-white'
                : 'border-white/10 text-white/40 hover:border-white/40 hover:text-white/80',
      ].join(' ')}
    >
      <span className="shrink-0 w-6 text-[11px] tabular-nums opacity-55">
        {(i + 1).toString().padStart(2, '0')}
      </span>
      {/* Only as wide as the name: clicks beside it load the song, and WebKit
          won't start a row drag from blank space in the input's own box. */}
      <div className="min-w-0 mr-auto">
        <input
          type="text"
          value={song?.name ?? ''}
          placeholder={filled ? `song ${i + 1}` : '—'}
          onChange={(e) => onRename(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          draggable={false}
          disabled={!filled}
          style={{ width: `${Math.max(8, song?.name?.length ?? 0) * 1.2 + 1}ch` }}
          className={[
            'block max-w-full bg-transparent border-none p-0 text-[15px] uppercase tracking-widest truncate focus:outline-none focus:ring-0',
            filled
              ? 'text-white/90 placeholder:text-white/40'
              : 'text-white/40 placeholder:text-white/25 pointer-events-none',
          ].join(' ')}
        />
        {path && (
          <div className="text-[10px] normal-case tracking-normal opacity-40 truncate">
            {path.split('/').pop()}
          </div>
        )}
      </div>
      {song && (
        <span className="shrink-0 text-[11px] tabular-nums opacity-55">
          {songSummary(song)}
        </span>
      )}
      <span className="shrink-0 w-20 text-right text-[10px] opacity-55">
        {stateLabel}
      </span>
    </div>
  );
}

export function PerformanceDialog({ open, onClose }: PerformanceDialogProps) {
  const performance = useSequencerStore((s) => s.performance);
  const playing = useSequencerStore((s) => s.playing);
  const snapSong = useSequencerStore((s) => s.snapSong);
  const setSongPath = useSequencerStore((s) => s.setSongPath);
  const clearSong = useSequencerStore((s) => s.clearSong);
  const moveSong = useSequencerStore((s) => s.moveSong);
  const importSong = useSequencerStore((s) => s.importSong);
  const setPerformanceTailOutBars = useSequencerStore(
    (s) => s.setPerformanceTailOutBars,
  );
  const setPerformanceAutoAdvance = useSequencerStore(
    (s) => s.setPerformanceAutoAdvance,
  );
  const setPerformanceName = useSequencerStore((s) => s.setPerformanceName);
  const setSongName = useSequencerStore((s) => s.setSongName);

  const [importError, setImportError] = useState<string | null>(null);
  // Drag-to-reorder state. dragSource is the slot the user picked up;
  // dragOverSlot is the card the cursor is currently hovering over with
  // a valid drop (different from source, source is filled). Both reset
  // on dragEnd / drop.
  const [dragSource, setDragSource] = useState<number | null>(null);
  const [dragOverSlot, setDragOverSlot] = useState<number | null>(null);

  // Reset import error when dialog opens/closes so a stale message doesn't
  // hang around the next time the user opens it.
  useEffect(() => {
    if (!open) setImportError(null);
  }, [open]);

  if (!open) return null;

  const hasEmptySlot = performance.songs.some((s) => s === null);

  // Snapping is save-first gated: the slot's identity IS the .seq on disk,
  // so an unbound working song runs the save-as dialog before it can land.
  const handleSnapIntoSlot = async (i: number) => {
    const path = await ensureWorkingSongSaved();
    if (!path) return;
    snapSong(i);
    setSongPath(i, path);
  };

  const handleSnapIntoNextEmpty = () => {
    const idx = performance.songs.findIndex((s) => s === null);
    if (idx === -1) return;
    void handleSnapIntoSlot(idx);
  };

  const handleImportSongClick = async () => {
    if (!hasEmptySlot) return;
    try {
      const { open: pickFile } = await import('@tauri-apps/plugin-dialog');
      const picked = await pickFile({
        multiple: false,
        filters: SONG_FILTER,
      });
      if (!picked || typeof picked !== 'string') return;
      const text = await invoke<string>('read_text_file', { path: picked });
      setImportError(null);
      const song = parseSongFromSeq(text);
      if (!song) {
        setImportError('could not parse this .seq file');
        return;
      }
      // .seq files may carry no title — use the filename (sans path +
      // extension) so imported songs land labeled in the set. The picked
      // path becomes the slot's reference.
      const named = song.name
        ? song
        : { ...song, name: songNameFromFilename(picked) };
      const slot = importSong(named, picked);
      if (slot === null) {
        setImportError('all song slots are full — clear one first');
      }
    } catch (err) {
      console.error('[performance] import song failed:', err);
      setImportError('import failed — see console');
    }
  };

  const handleSavePerformanceAsSeqset = async () => {
    setImportError(null);
    const defaultName = `${filenameSlug(performance.name, 'newspeech-set')}.seqset`;
    try {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const { documentDir, join } = await import('@tauri-apps/api/path');
      let defaultPath: string | undefined;
      try {
        defaultPath = await join(await documentDir(), defaultName);
      } catch {
        defaultPath = defaultName;
      }
      // Location first — legacy embedded slots extract to .seq files
      // BESIDE the set, so the folder has to be known before serializing.
      const picked = await save({ defaultPath, filters: SEQSET_FILTER });
      if (!picked) return;
      // The active song IS the live working state — flush it to its .seq
      // (save-as if unbound) so the set references what's audible now.
      const st = useSequencerStore.getState();
      if (
        st.performance.activeSong !== null &&
        st.performance.songs[st.performance.activeSong]
      ) {
        const songPath = await ensureWorkingSongSaved();
        if (!songPath) return;
        setSongPath(st.performance.activeSong, songPath);
      }
      // Extract path-less slots (embedded songs from a legacy .seqset, or
      // pre-reference sessions) into real files — one save fully migrates.
      const setDir = dirOf(picked);
      const perf = useSequencerStore.getState().performance;
      const extracted: string[] = [];
      for (let i = 0; i < PERFORMANCE_SLOT_COUNT; i++) {
        const song = perf.songs[i];
        if (!song || perf.songPaths[i]) continue;
        const base = filenameSlug(song.name, `song-${i + 1}`);
        let path = `${setDir}/${base}.seq`;
        for (let n = 2; (await fileExists(path)); n++) {
          path = `${setDir}/${base}-${n}.seq`;
        }
        await invoke('save_text_file', { path, contents: songToSeqText(song) });
        setSongPath(i, path);
        extracted.push(path.split('/').pop() ?? path);
      }
      await invoke('save_text_file', {
        path: picked,
        contents: exportPerformance(picked),
      });
      useSequencerStore.getState().pushToast({
        kind: 'success',
        text: extracted.length
          ? `set saved · extracted ${extracted.join(' · ')}`
          : 'set saved',
        revealPath: setDir,
      });
    } catch (err) {
      console.error('[performance] save seqset failed:', err);
      useSequencerStore.getState().pushToast({
        kind: 'error',
        text: `set save failed · ${String(err)}`,
      });
    }
  };

  const handleLoadSeqsetClick = async () => {
    try {
      const { open: pickFile } = await import('@tauri-apps/plugin-dialog');
      const picked = await pickFile({
        multiple: false,
        filters: SEQSET_FILTER,
      });
      if (!picked || typeof picked !== 'string') return;
      setImportError(null);
      const result = await loadSeqsetFile(picked);
      if (!result.ok) {
        setImportError(result.error);
        return;
      }
      if (result.missing.length) {
        setImportError(
          `missing song file${result.missing.length > 1 ? 's' : ''}: ${result.missing.join(', ')}`,
        );
      }
    } catch (err) {
      console.error('[performance] load seqset failed:', err);
      setImportError('load failed — see console');
    }
  };

  const isTailingOut =
    performance.pendingSong !== null && performance.tailOutBarsRemaining > 0;

  const status = playing
    ? isTailingOut
      ? `ending current song, ${performance.tailOutBarsRemaining} bar${performance.tailOutBarsRemaining === 1 ? '' : 's'} until swap`
      : performance.pendingSong !== null
        ? `queued: song ${performance.pendingSong + 1}`
        : 'playing: a click queues the song after the tail-out'
    : 'stopped: a click loads the song now';

  return (
    <FullScreenDialog title="performance" onClose={onClose}>
      <DialogColumns
        main={
          <>
          <div className="shrink-0 flex items-center justify-between gap-6 mb-4">
            <div className="text-[11px] normal-case tracking-normal text-white/55 truncate">
              {status}
            </div>
            <div className="shrink-0 flex items-center gap-2">
              <button
                type="button"
                onClick={handleSnapIntoNextEmpty}
                disabled={!hasEmptySlot}
                title={
                  hasEmptySlot
                    ? 'snap the current piece into the next empty song slot'
                    : 'all song slots full — clear one first'
                }
                className={actionClass(hasEmptySlot)}
              >
                snap current
              </button>
              <button
                type="button"
                onClick={() => void handleImportSongClick()}
                disabled={!hasEmptySlot}
                title={
                  hasEmptySlot
                    ? 'import a .seq file into the next empty song slot'
                    : 'all song slots full — clear one first'
                }
                className={actionClass(hasEmptySlot)}
              >
                import song
              </button>
            </div>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-2">
            {Array.from({ length: PERFORMANCE_SLOT_COUNT }, (_, i) => {
              const filled = !!performance.songs[i];
              return (
                <SongSlotRow
                  key={i}
                  i={i}
                  song={performance.songs[i]}
                  path={performance.songPaths[i]}
                  playing={playing}
                isActive={performance.activeSong === i}
                  isPending={performance.pendingSong === i}
                  isTailingOut={performance.pendingSong === i && isTailingOut}
                  isDragging={dragSource === i}
                  isDragOver={dragOverSlot === i && dragSource !== null && dragSource !== i}
                  draggable={filled}
                  onClick={() => switchToSong(i)}
                  onShiftClick={() => void handleSnapIntoSlot(i)}
                  onCmdClick={() => clearSong(i)}
                  onRename={(name) => setSongName(i, name)}
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', String(i));
                    setDragSource(i);
                  }}
                  onDragEnd={() => {
                    setDragSource(null);
                    setDragOverSlot(null);
                  }}
                  onDragOver={(e) => {
                    if (dragSource === null || dragSource === i) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (dragOverSlot !== i) setDragOverSlot(i);
                  }}
                  onDragLeave={() => {
                    if (dragOverSlot === i) setDragOverSlot(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (dragSource !== null && dragSource !== i) {
                      moveSong(dragSource, i);
                    }
                    setDragSource(null);
                    setDragOverSlot(null);
                  }}
                />
              );
            })}
          </div>
          </>
        }
        side={
          <>
          <DialogSection label="set">
            <input
              type="text"
              value={performance.name ?? ''}
              placeholder="untitled set"
              onChange={(e) => setPerformanceName(e.target.value)}
              className="w-full bg-transparent border border-white/15 px-3 text-[13px] tracking-widest text-white placeholder:text-white/30 focus:outline-none focus:border-white h-[36px] mb-3"
            />
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleSavePerformanceAsSeqset()}
                title="save the whole performance (all songs) as a .seqset file"
                className={actionClass(true)}
              >
                save set
              </button>
              <button
                type="button"
                onClick={() => void handleLoadSeqsetClick()}
                title="load a .seqset file — replaces the current performance"
                className={actionClass(true)}
              >
                load set
              </button>
            </div>
            {importError && (
              <div className="text-[11px] normal-case tracking-normal text-white mt-3">
                {importError}
              </div>
            )}
          </DialogSection>

          <DialogSection label="between songs">
            <label className="flex items-center gap-3 text-[11px]">
              <input
                type="number"
                min={0}
                max={32}
                value={performance.tailOutBars}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  if (Number.isFinite(n)) setPerformanceTailOutBars(n);
                }}
                className="w-16 bg-transparent border border-white/15 px-2 text-[13px] tracking-widest text-white tabular-nums focus:outline-none focus:border-white h-[36px]"
              />
              tail-out bars
            </label>
            <DialogNote>
              bars to let voices ring out before the queued song starts.
              0 = swap on the next bar.
            </DialogNote>
            <button
              type="button"
              onClick={() => setPerformanceAutoAdvance(!performance.autoAdvance)}
              className={`mt-6 ${toggleClass(performance.autoAdvance === true)}`}
              title="when a song in song mode reaches its end, go on to the next song in the set"
            >
              {performance.autoAdvance ? '●' : '○'} walk the set
            </button>
            <DialogNote>
              no song loops: each one in song mode plays once, then the next
              starts after the tail-out. the set ends after the last song.
            </DialogNote>
          </DialogSection>

          <DialogSection label="song slots">
            <DialogKeys
              keys={[
                ['click', 'load the song'],
                ['shift-click', 'snap current into the slot'],
                ['cmd-click', 'clear the slot'],
                ['drag', 'change the order'],
                ['name', 'click it to type a new one'],
              ]}
            />
          </DialogSection>
          </>
        }
      />
    </FullScreenDialog>
  );
}

// Small button to mount in the toolbar that opens the performance dialog.
// Mirrors InstrumentLibraryButton's pattern — local open state, dialog
// portal'd to body, no other side effects.
export function PerformanceButton() {
  const [open, setOpen] = useState(false);
  const activeSong = useSequencerStore((s) => s.performance.activeSong);
  const pendingSong = useSequencerStore((s) => s.performance.pendingSong);
  const label =
    pendingSong !== null
      ? `perf · → ${pendingSong + 1}`
      : activeSong !== null
        ? `perf · ${activeSong + 1}`
        : 'perf';
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title="performance — stack songs, switch with tail-out, save .seqset"
        className="px-2 text-[11px] uppercase tracking-widest border border-white/15 text-white/60 hover:text-white hover:border-white transition-colors inline-flex items-center justify-center h-[28px]"
      >
        {label}
      </button>
      <PerformanceDialog open={open} onClose={() => setOpen(false)} />
    </>
  );
}
