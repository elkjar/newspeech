import { useEffect, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import {
  getConfiguredRecordingsDir,
  setConfiguredRecordingsDir,
} from '../audio/recorderConfig';
import {
  getConfiguredUserSamplesDir,
  setConfiguredUserSamplesDir,
  resolveUserSamplesDir,
  scanAndLoadUserSamples,
} from '../instruments/userSamplesDir';
import {
  getConfiguredInstrumentsDir,
  resolveInstrumentsDir,
  setConfiguredInstrumentsDir,
} from '../instruments/instrumentsDir';
import { syncUserInstrumentsFromDisk } from '../instruments/userInstrumentsStore';
import { MidiBar } from './MidiBar';
import { InstrumentLibraryPane } from './InstrumentLibraryPane';
import { SampleLibraryPane } from './SampleLibraryPane';
import { NativeAudioPanel } from './NativeAudioPanel';
import { FullScreenDialog, actionClass, toggleClass } from './FullScreenDialog';
import { runUpdateCheck } from '../updater';
import { useSequencerStore } from '../state/store';
import pkg from '../../package.json';

const NATIVE = isTauri();
const APP_VERSION: string = pkg.version;

// App settings, full screen. Three columns on the main page (audio device; mix
// routing, live and version; midi and folders), and a tab each for the midi
// and sample instrument libraries.

const TABS = [
  ['main', 'settings'],
  ['instruments', 'midi instruments'],
  ['samples', 'sample instruments'],
] as const;
const COLUMN = 'min-h-0 min-w-0 overflow-y-auto px-8 py-6 flex flex-col gap-10';

export function SettingsDialog({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [recordingsDir, setRecordingsDir] = useState<string | null>(null);
  const [isCustomRecordingsDir, setIsCustomRecordingsDir] = useState(false);
  const [userSamplesDir, setUserSamplesDir] = useState<string | null>(null);
  const [isCustomUserSamplesDir, setIsCustomUserSamplesDir] = useState(false);
  const [rescanStatus, setRescanStatus] = useState<string | null>(null);
  const [instrumentsDir, setInstrumentsDir] = useState<string | null>(null);
  const [isCustomInstrumentsDir, setIsCustomInstrumentsDir] = useState(false);
  const [instrumentsStatus, setInstrumentsStatus] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<string | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [view, setView] = useState<'main' | 'instruments' | 'samples'>('main');
  const liveMasterOff = useSequencerStore((s) => s.liveMasterOff);
  const setLiveMasterOff = useSequencerStore((s) => s.setLiveMasterOff);

  // Reset to main view whenever the dialog closes so reopening always
  // lands on the top-level sections.
  useEffect(() => {
    if (!open) setView('main');
  }, [open]);

  const refreshRecordingsDir = async () => {
    if (!NATIVE) return;
    const override = getConfiguredRecordingsDir();
    if (override) {
      setRecordingsDir(override);
      setIsCustomRecordingsDir(true);
      return;
    }
    try {
      const dir = await invoke<string>('get_recordings_dir');
      setRecordingsDir(dir);
      setIsCustomRecordingsDir(false);
    } catch (err) {
      console.warn('[settings] get_recordings_dir failed:', err);
    }
  };

  const refreshUserSamplesDir = async () => {
    if (!NATIVE) return;
    const override = getConfiguredUserSamplesDir();
    setIsCustomUserSamplesDir(!!override);
    const dir = await resolveUserSamplesDir();
    setUserSamplesDir(dir);
  };

  const refreshInstrumentsDir = async () => {
    if (!NATIVE) return;
    const override = getConfiguredInstrumentsDir();
    setIsCustomInstrumentsDir(!!override);
    const dir = await resolveInstrumentsDir();
    // a chosen folder that isn't there right now (Dropbox not mounted)
    setInstrumentsDir(dir ?? (override ? `${override} — not found` : null));
  };

  useEffect(() => {
    if (!open) return;
    if (NATIVE) {
      void refreshRecordingsDir();
      void refreshUserSamplesDir();
      void refreshInstrumentsDir();
    }
  }, [open]);

  if (!open) return null;

  const revealRecordings = async () => {
    if (!recordingsDir) return;
    try {
      await invoke('reveal_in_finder', { path: recordingsDir });
    } catch (err) {
      console.warn('[settings] reveal_in_finder failed:', err);
    }
  };

  const changeRecordings = async () => {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const picked = await open({
        directory: true,
        multiple: false,
        defaultPath: recordingsDir ?? undefined,
      });
      if (picked && typeof picked === 'string') {
        setConfiguredRecordingsDir(picked);
        await refreshRecordingsDir();
      }
    } catch (err) {
      console.warn('[settings] change recordings dir failed:', err);
    }
  };

  const resetRecordings = async () => {
    setConfiguredRecordingsDir(null);
    await refreshRecordingsDir();
  };

  const revealUserSamples = async () => {
    if (!userSamplesDir) return;
    try {
      await invoke('reveal_in_finder', { path: userSamplesDir });
    } catch (err) {
      console.warn('[settings] reveal_in_finder failed:', err);
    }
  };

  const changeUserSamples = async () => {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const picked = await open({
        directory: true,
        multiple: false,
        defaultPath: userSamplesDir ?? undefined,
      });
      if (picked && typeof picked === 'string') {
        setConfiguredUserSamplesDir(picked);
        await refreshUserSamplesDir();
        await runRescan();
      }
    } catch (err) {
      console.warn('[settings] change user samples dir failed:', err);
    }
  };

  const resetUserSamples = async () => {
    setConfiguredUserSamplesDir(null);
    await refreshUserSamplesDir();
    await runRescan();
  };

  const revealInstruments = async () => {
    const dir = await resolveInstrumentsDir();
    if (!dir) return;
    try {
      await invoke('reveal_in_finder', { path: dir });
    } catch (err) {
      console.warn('[settings] reveal_in_finder failed:', err);
    }
  };

  // Folder switch: an empty folder gets the current library written into
  // it; a folder that already has instruments replaces the library.
  const switchInstrumentsDir = async (dir: string | null) => {
    setConfiguredInstrumentsDir(dir);
    await refreshInstrumentsDir();
    const r = await syncUserInstrumentsFromDisk({ seedIfEmpty: true });
    setInstrumentsStatus(
      r.status === 'unavailable'
        ? 'folder not found — library unchanged'
        : r.status === 'seeded'
          ? `wrote ${r.count} ${r.count === 1 ? 'instrument' : 'instruments'} into the folder`
          : `loaded ${r.count} ${r.count === 1 ? 'instrument' : 'instruments'} from the folder`,
    );
  };

  const changeInstruments = async () => {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const picked = await open({
        directory: true,
        multiple: false,
        defaultPath: (await resolveInstrumentsDir()) ?? undefined,
      });
      if (picked && typeof picked === 'string') await switchInstrumentsDir(picked);
    } catch (err) {
      console.warn('[settings] change instruments dir failed:', err);
    }
  };

  const runRescan = async () => {
    if (!NATIVE) return;
    setScanning(true);
    setRescanStatus('scanning…');
    try {
      const result = await scanAndLoadUserSamples();
      if (result.errors.length > 0) {
        setRescanStatus(
          `loaded ${result.loaded}, ${result.errors.length} failed — see console`,
        );
        for (const err of result.errors) console.warn('[user samples]', err);
      } else if (result.skipped > 0) {
        setRescanStatus('no user samples dir configured');
      } else {
        setRescanStatus(`loaded ${result.loaded} ${result.loaded === 1 ? 'kit' : 'kits'}`);
      }
    } catch (err) {
      console.warn('[settings] rescan failed:', err);
      setRescanStatus(`error — see console`);
    } finally {
      setScanning(false);
    }
  };

  const live = (
    <Section label="live">
      <button
        type="button"
        aria-pressed={liveMasterOff}
        onClick={() => setLiveMasterOff(!liveMasterOff)}
        className={`self-start ${toggleClass(liveMasterOff)}`}
      >
        {liveMasterOff ? '●' : '○'} bypass master processing
      </button>
      <div className="text-white/55 text-[11px]">
        turns the master section off for every song, for when bus processing runs
        outboard after the rack. songs keep their own master settings.
      </div>
    </Section>
  );
  const version = (
    <Section label="version">
      <div className="flex items-center gap-3">
        <span className="text-white tabular-nums">{APP_VERSION}</span>
        {NATIVE && (
          <button
            type="button"
            disabled={checkingUpdate}
            onClick={() => {
              setCheckingUpdate(true);
              setUpdateStatus('checking…');
              void runUpdateCheck(true).then((status) => {
                setUpdateStatus(status);
                setCheckingUpdate(false);
              });
            }}
            className={actionClass(!checkingUpdate)}
          >
            check for updates
          </button>
        )}
      </div>
      {updateStatus && <div className="text-white/55 text-[11px]">{updateStatus}</div>}
    </Section>
  );
  const libraryPage = view !== 'main';

  return (
    <FullScreenDialog
      title="settings"
      onClose={onClose}
      header={
        <div className="flex items-center gap-2">
          {TABS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setView(id)}
              className={[
                'px-3 py-1 text-[11px] uppercase tracking-widest border transition-colors',
                view === id
                  ? 'bg-white text-ink border-white'
                  : 'border-white/15 text-white/60 hover:text-white hover:border-white',
              ].join(' ')}
            >
              {id === 'main' ? 'app' : label}
            </button>
          ))}
        </div>
      }
    >
      {libraryPage ? (
        <div className="h-full overflow-y-auto px-8 py-6">
          {view === 'instruments' ? <InstrumentLibraryPane /> : <SampleLibraryPane />}
        </div>
      ) : (
        <div
          className={`h-full grid divide-x divide-white/15 normal-case tracking-normal text-[12px] ${NATIVE ? 'grid-cols-3' : 'grid-cols-2'}`}
        >
          {NATIVE && <NativeAudioPanel columnClass={COLUMN} routingExtra={<>{live}{version}</>} />}
          {!NATIVE && <div className={COLUMN}>{live}{version}</div>}

          <div className={COLUMN}>
            <Section label="midi">
              <MidiBar />
            </Section>

            {NATIVE && (
              <Section label="folders">
                <SettingRow
                  label="recordings"
                  description="where recorded takes are saved"
                  value={recordingsDir ?? '…'}
                  actions={[
                    { label: 'open', onClick: revealRecordings, disabled: !recordingsDir },
                    { label: 'change…', onClick: changeRecordings },
                    ...(isCustomRecordingsDir
                      ? [{ label: 'reset', onClick: resetRecordings }]
                      : []),
                  ]}
                />
                <SettingRow
                  label="samples"
                  description="sample packs: type/<name>/sample-<note>.wav"
                  value={userSamplesDir ?? '…'}
                  status={rescanStatus}
                  actions={[
                    { label: 'open', onClick: revealUserSamples, disabled: !userSamplesDir },
                    { label: 'change…', onClick: changeUserSamples },
                    { label: scanning ? 'scanning…' : 'rescan', onClick: runRescan, disabled: scanning || !userSamplesDir },
                    ...(isCustomUserSamplesDir
                      ? [{ label: 'reset', onClick: resetUserSamples }]
                      : []),
                  ]}
                />
                <SettingRow
                  label="midi instruments"
                  description="one .midiinstrument file each. point two machines at the same folder to share them"
                  value={instrumentsDir ?? '…'}
                  status={instrumentsStatus}
                  actions={[
                    { label: 'open', onClick: revealInstruments, disabled: !instrumentsDir },
                    { label: 'change…', onClick: changeInstruments },
                    ...(isCustomInstrumentsDir
                      ? [{ label: 'reset', onClick: () => void switchInstrumentsDir(null) }]
                      : []),
                  ]}
                />
              </Section>
            )}
          </div>
        </div>
      )}
    </FullScreenDialog>
  );
}

function Section({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="text-[11px] uppercase tracking-widest text-white/55">{label}</div>
      {children}
    </div>
  );
}

function SettingRow({
  label,
  description,
  value,
  status,
  actions,
}: {
  label: string;
  description: string;
  value: string;
  status?: string | null;
  actions: { label: string; onClick: () => void; disabled?: boolean }[];
}) {
  return (
    <div className="flex flex-col gap-1.5 p-4 border border-white/15">
      <div className="text-[11px] uppercase tracking-widest text-white">{label}</div>
      <div className="text-white/80 text-[11px] break-all">{value}</div>
      <div className="text-white/55 text-[11px]">{description}</div>
      <div className="flex flex-wrap items-center gap-2 mt-2">
        {actions.map((a) => (
          <button
            key={a.label}
            type="button"
            onClick={a.onClick}
            disabled={a.disabled}
            className={actionClass(!a.disabled)}
          >
            {a.label}
          </button>
        ))}
      </div>
      {status && <div className="text-white text-[11px] mt-1">{status}</div>}
    </div>
  );
}
