// EDIT / PERFORM switch. The rules live in store.ts (see WorkMode); this adds
// what the store can't see: the loop and noise units keep their settings in
// audio modules, and Ghost comes back the way it was when you return to PERFORM.
import {
  useSequencerStore,
  adoptOpenedSong,
  type SequencerState,
  type WorkMode,
} from './store';
import { applyLoopSettings, loopParamValues, type LoopSettings } from '../audio/loops';
import { applyNoiseSettings, noiseSettingsValues, type NoiseSettings } from '../audio/noise';

interface Units {
  loop: LoopSettings;
  noise: NoiseSettings;
}
let units: Units | null = null;
let ghostInPerform = false;

const liveUnits = (): Units => ({ loop: { ...loopParamValues() }, noise: { ...noiseSettingsValues() } });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function setWorkMode(mode: WorkMode): void {
  const s = useSequencerStore.getState();
  if (s.workMode === mode) return;
  if (mode === 'perform') {
    units = liveUnits();
    s.setWorkMode('perform');
    if (ghostInPerform) useSequencerStore.getState().setSceneGraphEnabled(true);
    return;
  }
  ghostInPerform = s.sceneGraph.enabled;
  s.setWorkMode('edit');
  const u = units;
  units = null;
  if (!u) return;
  const now = liveUnits();
  if (!same(now.loop, u.loop)) applyLoopSettings(u.loop);
  if (!same(now.noise, u.noise)) applyNoiseSettings(u.noise);
}

// The unit settings a save should write.
export function writtenUnits(): Units {
  return useSequencerStore.getState().written && units ? units : liveUnits();
}

// A file was opened. The mode stays; while performing, the new file becomes the
// written song.
export function songOpened(before: SequencerState): void {
  adoptOpenedSong(before);
  if (useSequencerStore.getState().written) units = liveUnits();
}
