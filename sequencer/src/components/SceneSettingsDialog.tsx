import { useEffect, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import {
  useSequencerStore,
  BANK_SLOT_COUNT,
  SCENE_SHAPES,
  type SceneShape,
} from '../state/store';
import {
  exportSceneAsSeqscene,
  filenameSlug,
  parseSceneFromSeq,
  parseSceneFromSeqscene,
} from '../state/persist';
import { sampleShape } from '../ghost/shape';
import {
  FullScreenDialog,
  DialogColumns,
  DialogSection,
  DialogNote,
  actionClass,
} from './FullScreenDialog';

// Full-screen scene config — owns all per-scene ghost behavior knobs
// that don't belong on the always-visible top bar. The top bar (GhostDebug)
// stays read-only; this dialog is where you author scene-level intent.
//
// Sections:
//   left:
//   - shape (entropy curve type: sustain / build / arc / wave / decay)
//   - per-bank dwell overrides (lock specific banks to specific bar counts)
//   right:
//   - scene length (phaseLength in bars — drives shape phase + auto-advance)
//   - bank order mode (entropy: shape curve picks; sequence: slot order walk)
//   - import / export (.seqscene save/load)

type SceneSettingsDialogProps = {
  open: boolean;
  onClose: () => void;
};

const SHAPE_NOTE: Record<SceneShape, string> = {
  sustain: 'no curve: banks chosen by zig-zag from current entropy',
  build: 'low to high entropy, holds at the peak',
  arc: 'low to high to low, once per scene',
  wave: 'up and down, repeats every scene length',
  decay: 'high to low entropy, holds at the floor',
};

// Curve drawn to fill its tile.
function ShapeCurve({ shape }: { shape: SceneShape }) {
  const samples = sampleShape(shape, 0, 1, 48);
  const points = samples
    .map((v, i) => `${((i / (samples.length - 1)) * 100).toFixed(2)},${(38 - v * 36).toFixed(2)}`)
    .join(' ');
  return (
    <svg viewBox="0 0 100 40" preserveAspectRatio="none" className="w-full flex-1 min-h-0">
      <polyline
        points={points}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

export function SceneSettingsDialog({ open, onClose }: SceneSettingsDialogProps) {
  const sceneGraph = useSequencerStore((s) => s.sceneGraph);
  const banks = useSequencerStore((s) => s.banks);
  const setSceneGraphShape = useSequencerStore((s) => s.setSceneGraphShape);
  const setSceneGraphPhaseLength = useSequencerStore(
    (s) => s.setSceneGraphPhaseLength,
  );
  const setSceneGraphBankOrderMode = useSequencerStore(
    (s) => s.setSceneGraphBankOrderMode,
  );
  const setBankDwell = useSequencerStore((s) => s.setBankDwell);
  const importScene = useSequencerStore((s) => s.importScene);
  const composition = useSequencerStore((s) => s.composition);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [ioMessage, setIoMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(
    null,
  );

  const filledSlotCount = composition.scenes.reduce(
    (acc, s) => acc + (s ? 1 : 0),
    0,
  );
  const hasEmptySlot = filledSlotCount < composition.scenes.length;
  const activeSceneIndex = composition.activeScene;
  const activeSceneName =
    activeSceneIndex !== null
      ? composition.scenes[activeSceneIndex]?.name
      : undefined;

  useEffect(() => {
    if (open) setIoMessage(null);
  }, [open]);

  // Save current state as .seqscene. Uses active scene name (if any) for
  // the default filename, falls back to a timestamped slug otherwise.
  const handleSaveScene = async () => {
    setIoMessage(null);
    const code = exportSceneAsSeqscene();
    const defaultName = `${filenameSlug(activeSceneName, 'newspeech-scene')}.seqscene`;
    if (isTauri()) {
      try {
        const { save } = await import('@tauri-apps/plugin-dialog');
        const { documentDir, join } = await import('@tauri-apps/api/path');
        let defaultPath: string | undefined;
        try {
          defaultPath = await join(await documentDir(), defaultName);
        } catch {
          defaultPath = defaultName;
        }
        const picked = await save({
          defaultPath,
          filters: [{ name: 'Sequence scene', extensions: ['seqscene'] }],
        });
        if (!picked) return;
        await invoke('save_text_file', { path: picked, contents: code });
        setIoMessage({ kind: 'ok', text: 'scene exported' });
      } catch (err) {
        console.error('[scene save] failed:', err);
        setIoMessage({ kind: 'err', text: 'save failed — see console' });
      }
      return;
    }
    const blob = new Blob([code], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = defaultName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // Try `.seqscene` strict parse first; fall back to `parseSceneFromSeq`
  // which extracts the active scene from a full song file. Lets pre-split
  // saves drop into scene slots without manual conversion.
  const importFromText = (text: string) => {
    setIoMessage(null);
    const scene = parseSceneFromSeqscene(text) ?? parseSceneFromSeq(text);
    if (!scene) {
      setIoMessage({ kind: 'err', text: 'could not parse this file' });
      return;
    }
    const slot = importScene(scene);
    if (slot === null) {
      setIoMessage({ kind: 'err', text: 'all scene slots full — clear one first' });
      return;
    }
    setIoMessage({ kind: 'ok', text: `imported into scene slot ${slot + 1}` });
  };

  const handleImportScene = async () => {
    if (!hasEmptySlot) {
      setIoMessage({ kind: 'err', text: 'all scene slots full — clear one first' });
      return;
    }
    if (isTauri()) {
      try {
        const { open: pickFile } = await import('@tauri-apps/plugin-dialog');
        const picked = await pickFile({
          multiple: false,
          filters: [
            { name: 'Sequence scene', extensions: ['seqscene', 'seq', 'seqcomp', 'json'] },
          ],
        });
        if (!picked || typeof picked !== 'string') return;
        const text = await invoke<string>('read_text_file', { path: picked });
        importFromText(text);
      } catch (err) {
        console.error('[scene import] tauri picker failed:', err);
        setIoMessage({ kind: 'err', text: 'import failed — see console' });
      }
      return;
    }
    fileInputRef.current?.click();
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    importFromText(text);
    e.target.value = '';
  };

  if (!open) return null;

  // All 16 slots regardless of fill/kind — granular control per-slot.
  // Empty slots show a disabled input (no slot to write to).
  const slots = Array.from({ length: BANK_SLOT_COUNT }, (_, i) => ({
    slot: i,
    bank: banks[i],
  }));

  const modeClass = (on: boolean) =>
    [
      'px-3 py-1 text-[11px] uppercase tracking-widest border transition-colors',
      on
        ? 'border-white text-white bg-white/10'
        : 'border-white/15 text-white/55 hover:text-white hover:border-white',
    ].join(' ');
  const dwellTotal = banks.reduce((acc, b) => acc + (b?.dwellBars ?? 0), 0);

  return (
    <FullScreenDialog title="scene settings" onClose={onClose}>
      <DialogColumns
        main={
          <div className="h-full overflow-y-auto flex flex-col gap-8">
            <div className="flex-1 min-h-[150px] max-h-[300px] flex flex-col">
              <div className="text-white/55 mb-2 text-[11px]">shape</div>
              <div className="flex-1 min-h-0 grid grid-cols-5 gap-2">
                {SCENE_SHAPES.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setSceneGraphShape(s)}
                    title={SHAPE_NOTE[s]}
                    aria-pressed={sceneGraph.shape === s}
                    className={[
                      'min-h-0 p-4 border flex flex-col gap-3 text-left transition-colors',
                      sceneGraph.shape === s
                        ? 'border-white bg-white/10 text-white'
                        : 'border-white/15 text-white/55 hover:border-white hover:text-white',
                    ].join(' ')}
                  >
                    <ShapeCurve shape={s} />
                    <span className="shrink-0 text-[11px] uppercase tracking-widest">{s}</span>
                  </button>
                ))}
              </div>
              <DialogNote>{SHAPE_NOTE[sceneGraph.shape]}</DialogNote>
            </div>

            <div className="flex-1 min-h-[230px] max-h-[420px] flex flex-col">
              <div className="text-white/55 mb-2 text-[11px]">bars per bank</div>
              <div className="flex-1 min-h-0 grid grid-cols-8 grid-rows-2 gap-2">
                {slots.map(({ slot, bank }) => {
                  const filled = !!bank;
                  return (
                    <label
                      key={slot}
                      className={[
                        'min-h-0 min-w-0 p-3 border flex flex-col justify-between transition-colors',
                        filled
                          ? 'border-white/25 focus-within:border-white'
                          : 'border-white/10 text-white/25',
                      ].join(' ')}
                    >
                      <span className="text-[11px] tabular-nums opacity-55">
                        {(slot + 1).toString().padStart(2, '0')}
                      </span>
                      <input
                        type="number"
                        min={1}
                        max={1024}
                        placeholder={filled ? 'auto' : '—'}
                        disabled={!filled}
                        value={bank?.dwellBars ?? ''}
                        onChange={(e) => {
                          const raw = e.target.value;
                          if (raw === '') {
                            setBankDwell(slot, null);
                            return;
                          }
                          const n = Number(raw);
                          if (Number.isFinite(n)) setBankDwell(slot, n);
                        }}
                        className={[
                          'w-full min-w-0 bg-transparent border-none p-0 text-[18px] tracking-widest tabular-nums focus:outline-none focus:ring-0',
                          filled
                            ? 'text-white placeholder:text-white/40'
                            : 'text-white/25 placeholder:text-white/25 cursor-not-allowed',
                        ].join(' ')}
                      />
                    </label>
                  );
                })}
              </div>
              <DialogNote>
                auto = scene length divided by the number of filled banks, ±15%. a
                number holds that bank for exactly that many bars when ghost picks it.
              </DialogNote>
            </div>
          </div>
        }
        side={
          <>
            <DialogSection label="scene length">
              <div className="flex items-center gap-3">
                <input
                  type="number"
                  min={1}
                  max={1024}
                  value={sceneGraph.phaseLength}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    if (Number.isFinite(n)) setSceneGraphPhaseLength(n);
                  }}
                  className="w-20 bg-transparent border border-white/15 px-2 text-[13px] tracking-widest text-white tabular-nums focus:outline-none focus:border-white h-[36px]"
                />
                <span className="text-[11px]">bars</span>
                <button
                  type="button"
                  onClick={() => setSceneGraphPhaseLength(dwellTotal)}
                  disabled={dwellTotal < 1}
                  title="set the scene length to the sum of the bank bars typed in"
                  className={`ml-auto ${actionClass(dwellTotal >= 1)}`}
                >
                  sum banks
                </button>
              </div>
              <DialogNote>
                how long the shape takes, and when the next scene starts.
              </DialogNote>
            </DialogSection>

            <DialogSection label="bank order">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSceneGraphBankOrderMode('entropy')}
                  className={modeClass(sceneGraph.bankOrderMode === 'entropy')}
                >
                  entropy
                </button>
                <button
                  type="button"
                  onClick={() => setSceneGraphBankOrderMode('sequence')}
                  className={modeClass(sceneGraph.bankOrderMode === 'sequence')}
                >
                  sequence
                </button>
              </div>
              <DialogNote>
                {sceneGraph.bankOrderMode === 'sequence'
                  ? 'banks play in slot order and wrap at the end.'
                  : 'banks are picked by the shape curve, entropy and slot.'}
              </DialogNote>
            </DialogSection>

            <DialogSection label="scene file">
              <div className="flex items-center flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void handleSaveScene()}
                  title="export the current state as a .seqscene file"
                  className={actionClass()}
                >
                  save scene
                </button>
                <button
                  type="button"
                  onClick={() => void handleImportScene()}
                  disabled={!hasEmptySlot}
                  title={
                    hasEmptySlot
                      ? 'import a scene file into the next empty scene slot'
                      : 'all scene slots full — clear one first'
                  }
                  className={actionClass(hasEmptySlot)}
                >
                  import scene
                </button>
              </div>
              {ioMessage && (
                <div
                  className={`mt-3 text-[11px] normal-case tracking-normal ${ioMessage.kind === 'ok' ? 'text-white/55' : 'text-white'}`}
                >
                  {ioMessage.text}
                </div>
              )}
            </DialogSection>

            <input
              ref={fileInputRef}
              type="file"
              accept=".seqscene,.seq,.seqcomp,.json,application/json"
              className="hidden"
              onChange={handleFileChange}
            />
          </>
        }
      />
    </FullScreenDialog>
  );
}
