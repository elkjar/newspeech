// The loop and noise units keep their knobs in audio modules that import the
// store, so the store reaches them through here. workMode.ts fills it in.
import type { LoopSettings } from '../audio/loops';
import type { NoiseSettings } from '../audio/noise';

export interface SongUnits {
  loop: LoopSettings;
  noise: NoiseSettings;
}

export const songUnits: {
  // The settings a save of the song writes.
  written: () => Partial<SongUnits>;
  // Put a song's settings in the units. Missing ones go back to defaults.
  open: (units: Partial<SongUnits>) => void;
} = {
  written: () => ({}),
  open: () => {},
};
