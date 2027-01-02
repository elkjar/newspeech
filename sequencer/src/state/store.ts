import { create } from 'zustand';
import { songUnits, type SongUnits } from './songUnits';
import type { Scale } from '../audio/scale';
import { emitStreamEvent } from '../stream/streamEvents';
import { euclidean } from '../audio/euclidean';
import { getOverlay, clearOverlay } from '../audio/mutationOverlay';
import { resetPadDrift } from '../audio/padState';
import { resetBranchWalk } from '../audio/treeState';
import { resetStepAccumulators, type AccumulatorCfg } from '../audio/accumulator';
import {
  defaultLFOs,
  freezeLFOs,
  unfreezeLFOs,
  markManualOverride,
  GLOBAL_TRACK_ID,
  type LFO,
  type LFOShape,
  type LFODestination,
} from '../audio/lfo';
import {
  PRESETS,
  getInstrument,
  sourceIsMelodic,
  type TrackSource,
} from '../instruments/library';
import { sendPatchSelect, resolveDeviceId } from '../audio/midiOut';
import { sendSongPatches } from '../audio/songPatches';
import { voiceTrackDefaults } from '../audio/voices';
import { bankEntropyTotal } from '../ghost/entropy';
import { noteDensityUserInput } from '../ghost/ghost';
import { ensureBothSections, hydrateTrack, hydrateLFOs, applyPositionalRoleDefaults, hydrateBanks, blankTrack } from './hydrate';
import {
  hydrateTape as hydrateTapeFromPreset,
  hydrateGlitch as hydrateGlitchFromPreset,
  hydrateReverb as hydrateReverbFromPreset,
  hydrateSaturation as hydrateSaturationFromPreset,
  hydrateMaster as hydrateMasterFromPreset,
  hydrateSceneGraph,
} from './persist';
import defaultPreset from './defaultPreset.json';
import type { TapeParams } from '../audio/tape';
import type { GlitchParams } from '../audio/glitch';
import type { ReverbParams } from '../audio/reverb';
import { DEFAULT_DELAY_PARAMS, type DelayParams } from '../audio/delay';
import type { SaturationParams } from '../audio/saturation';
import { MASTER_PRESETS, type MasterParams } from '../audio/master';
import {
  defaultChannelStrip,
  type ChannelStrip,
  type EqBand,
  type FatSettings,
  type CompSettings,
} from '../audio/channelStrip';
import type { ChordVoicing } from '../audio/chords';
import { resetChordContext } from '../audio/chordContext';

export type EditMode = 'live' | 'velocity' | 'chance' | 'ratchet' | 'timing' | 'gate';

// Which view the top multi-mode screen is showing. Ephemeral UI state (not
// persisted) — mirrors editMode. ROLL = focused-channel piano roll (default),
// LFO/FX/MASTER = the relocated control panels, PARAMS/AUTOMATION = the
// focused voice's instrument editor (the two halves of the old modal editor).
export type ScreenMode = 'roll' | 'lfo' | 'channel' | 'fx' | 'master' | 'params' | 'automation' | 'perform' | 'loops' | 'noise';

export interface StepSelection {
  trackId: string;
  index: number;
}

export interface Step {
  on: boolean;
  velocity: number;
  pitch: number;
  probability: number;
  ratchet: number;
  microTiming: number;
  gate: number;
  tieToNext: boolean;
  // Optional per-step chord-voicing plock. When undefined, dispatch falls
  // back to the track's `defaultChordVoicing`. The first per-step parameter
  // that's a sparse override rather than a direct field — kept as a clean
  // pattern for any future plocks.
  chordVoicing?: ChordVoicing;
  // Optional per-step accumulator: a deterministic pitch ladder that climbs by
  // `step` scale-degrees each time this step fires (see audio/accumulator.ts).
  // Undefined → no climb. Sparse plock, same shape as chordVoicing.
  accumulator?: AccumulatorCfg;
  // Optional per-step slice-random flag for slice-mode (break) voices. When
  // true, the step ignores its authored slice (step.pitch) and fires a fresh
  // random slice each time (see engine/tick.ts). Sparse plock — undefined off.
  sliceRandom?: boolean;
}

export interface EuclideanParams {
  hits: number;
  rotation: number;
}

export type TrackSection = 'drum' | 'melodic';

// How `step.pitch` is interpreted at dispatch on melodic tracks. Four modes:
//   - 'semitones' (UI: ignore) — independent. step.pitch is a scale-degree
//     offset against the scene tonic. Track doesn't follow the chord master.
//   - 'chord-tone' (UI: chord) — follower. step.pitch is an INDEX into the
//     chord master's current chord tones (root / 3rd / 5th / 7th / 9th /
//     11th depending on extension). Big leaps that lock to harmony.
//   - 'scale-tone' (UI: scale) — follower. step.pitch is a scale-degree
//     offset from the chord master's CURRENT root, using the scene scale.
//     Stepwise diatonic walks that move with the chord.
//   - 'root-follow' (UI: drone) — follower. step.pitch ignored, always
//     plays the chord master's current root.
// Row 0 (chord master) ignores its own pitchInterp at dispatch — uses its
// chord voicing for the whole trigger.
export type PitchInterp = 'semitones' | 'chord-tone' | 'scale-tone' | 'root-follow';

export const PITCH_INTERPS: PitchInterp[] = ['semitones', 'chord-tone', 'scale-tone', 'root-follow'];

export type StepRate = '2/1' | '1/1' | '1/2' | '1/4' | '1/8' | '1/16' | '1/32';

// Full rate set, longest-first to match dropdown order. Melodic rows expose
// all entries; drum rows are gated to DRUM_STEP_RATES via the row-panel UI to
// keep the drum workflow within familiar bounds.
export const STEP_RATES: StepRate[] = ['2/1', '1/1', '1/2', '1/4', '1/8', '1/16', '1/32'];
export const DRUM_STEP_RATES: StepRate[] = ['1/4', '1/8', '1/16', '1/32'];

// number of global scheduler ticks per row step. Scheduler runs at 32nds
// (8/beat = 32/bar in 4/4), so:
//   1/32 = 1, 1/16 = 2, 1/8 = 4, 1/4 = 8, 1/2 = 16, 1/1 = 32 (one bar), 2/1 = 64 (two bars).
// A 16-step row at 2/1 = 32 bars per cycle.
export const RATE_STRIDE: Record<StepRate, number> = {
  '2/1': 64,
  '1/1': 32,
  '1/2': 16,
  '1/4': 8,
  '1/8': 4,
  '1/16': 2,
  '1/32': 1,
};

export interface TrackMidi {
  channel: number;
  portName: string | null;
  program: number | null;
  bankMSB: number | null;
  bankLSB: number | null;
  note: number | null;
}

export interface Track {
  id: string;
  source: TrackSource;
  section: TrackSection;
  mute: boolean;
  solo: boolean;
  length: number;
  lastPitch: number;
  viewPage: number;
  mutation: number;
  rowRatchet: number;
  rate: StepRate;
  lockTiming: boolean;
  euclidean: EuclideanParams;
  steps: Step[];
  midi: TrackMidi;
  // sample/internal-synth playback level multiplier; no effect on MIDI velocity
  gain: number;
  // Wet/dry crossfade into the FX bus (0..1). 0 = pure dry, no FX bus
  // contribution. 0.5 = 50/50 dry + wet. 1.0 = pure wet (the dry leg
  // drops out and only the FX bus return is heard). LFO-modulatable.
  fxSend: number;
  // stereo placement (0..1, 0.5 = center). Mapped to [-1,+1] at the audio
  // boundary in samplePlayer. Internal voices/synths only — instrument MIDI
  // rows ignore this (same scope as `gain`).
  pan: number;
  // Track-level default chord voicing — applied by dispatch when a step has
  // no chordVoicing plock. Position-locked behavior (row 1 = chord master)
  // lands in Stage 5; Stage 4 just persists the field so per-step plocks
  // have something to fall back to.
  defaultChordVoicing: ChordVoicing;
  // How `step.pitch` is read on this track. Defaults are positional but
  // user-overridable via the row panel. Ignored for drum tracks and for the
  // chord master row (its own voicing drives the trigger).
  pitchInterp: PitchInterp;
  // Per-track octave offset in octave units (integer, semitones = octave*12).
  // Default 0 for most rows; bass row 1 defaults to -2 so the chord context's
  // root lands in bass range rather than chord-master range. Applied to every
  // melodic trigger after the role-based note resolution.
  octave: number;
  // Per-track Moog-style ladder filter (slice 1: cutoff + resonance). Both in
  // 0..1 store space. Cutoff log-maps to ~50..18000 Hz at the audio boundary;
  // 1.0 = fully open, transparent at default. Resonance 0..1 scales to feedback
  // gain 0..4 inside the worklet (self-oscillates at high values). Internal
  // voices only, same scope as gain/pan/fxSend.
  filterCutoff: number;
  filterResonance: number;
  // When true, retriggering this track chokes its previous active sample
  // sources (soft 20ms release). Useful for bass/lead roles where a long
  // sample tail layering on top of a new trigger sounds wrong. Off by
  // default. Composer sets it true on bass tracks via populateBass; pad /
  // motif / drum tracks leave it false so triggers layer naturally.
  monophonic: boolean;
  // v1 arpeggiator config — per-track toggle. When `on`, multi-note chord
  // triggers (voiceIntervals.length > 1) get split into N sequential
  // single-tone triggers spread evenly across the step duration. Single-
  // note triggers are unaffected. Pattern = "up" (chord intervals in
  // their natural order); range / pattern / gate selection deferred.
  arpConfig?: { on: boolean };
  // Runtime-only: true when this track is armed for MIDI input recording.
  // Only one track is armed at a time (setTrackInputArmed auto-disarms
  // others). Stripped on bank snapshot (cloneTrack zeroes it) so banks
  // never carry arm state — arming is purely a transient UI gesture.
  inputArmed?: boolean;
  // Physical output assignment (Tauri app only — the web build's stereo
  // mix bus ignores this). 0-indexed firstChannel; stereo=true routes
  // L→firstChannel + R→firstChannel+1 with the track's pan applied;
  // stereo=false sums L+R*0.5 into firstChannel with pan ignored
  // (bass / kick on a single mono out is the canonical use).
  output: TrackOutput;
}

export interface TrackOutput {
  firstChannel: number;
  stereo: boolean;
}

export const DEFAULT_TRACK_OUTPUT: TrackOutput = { firstChannel: 0, stereo: true };

// Global mix-routing config (Tauri / native engine only). Lives in
// localStorage so the user's physical-interface setup persists across
// app launches independently of any project preset.
//   • multiOut    — master switch. When OFF, every voice + the FX bus
//                   collapse to channels 1-2 regardless of per-track
//                   assignment. When ON, per-track outputs + FX output
//                   land on their configured channels.
//   • fxOutput    — where the FX bus (currently just reverb wet)
//                   lands when multiOut is ON. Default 1-2.
//   • fxBypass    — kills the entire FX chain (pre-master drive +
//                   reverb). Voice fxSend is treated as 0 so dry
//                   passes through at full level and no wet
//                   accumulates; the pre-master saturator is also
//                   skipped. Reverb's own bypass (ReverbParams.bypass)
//                   is independent — it skips only the reverb stage
//                   so the drive remains audible.
export interface NativeMix {
  multiOut: boolean;
  // First channel of the pair the finished mix plays on when multiOut is OFF
  // (0 = 1-2). A device without that pair plays on 1-2.
  mainOutput: number;
  fxOutput: TrackOutput;
  fxBypass: boolean;
  // Where the metronome click lands when multiOut is ON (folds to 1-2 when
  // OFF, like every other voice). Defaults to mono — a click cue is typically
  // a single dedicated channel (e.g. a performer's monitor send), not a pair.
  metronomeOutput: TrackOutput;
  // Output limiter: a brick wall on every output pair, the last thing before
  // the device, so a loud note can't clip the mixer or interface after it.
  limiter: boolean;
  limiterCeilingDb: number;
}

export const DEFAULT_NATIVE_MIX: NativeMix = {
  multiOut: false,
  mainOutput: 0,
  fxOutput: { firstChannel: 0, stereo: true },
  fxBypass: false,
  metronomeOutput: { firstChannel: 0, stereo: false },
  limiter: false,
  limiterCeilingDb: -6,
};

const LS_NATIVE_MIX = 'newspeech.sequencer.nativeMix';

function readPersistedNativeMix(): NativeMix {
  if (typeof localStorage === 'undefined') return { ...DEFAULT_NATIVE_MIX };
  try {
    const raw = localStorage.getItem(LS_NATIVE_MIX);
    if (!raw) return { ...DEFAULT_NATIVE_MIX };
    const v = JSON.parse(raw) as Partial<NativeMix>;
    const sanitizeOut = (
      o: Partial<TrackOutput> | undefined,
      fallback: TrackOutput,
    ): TrackOutput => {
      const src = o && typeof o === 'object' ? o : fallback;
      return {
        firstChannel:
          typeof src.firstChannel === 'number' && src.firstChannel >= 0
            ? Math.floor(src.firstChannel)
            : fallback.firstChannel,
        stereo: typeof src.stereo === 'boolean' ? src.stereo : fallback.stereo,
      };
    };
    return {
      multiOut: typeof v.multiOut === 'boolean' ? v.multiOut : DEFAULT_NATIVE_MIX.multiOut,
      mainOutput: sanitizeOut({ firstChannel: v.mainOutput }, { firstChannel: 0, stereo: true }).firstChannel,
      fxOutput: sanitizeOut(v.fxOutput, DEFAULT_NATIVE_MIX.fxOutput),
      fxBypass: typeof v.fxBypass === 'boolean' ? v.fxBypass : DEFAULT_NATIVE_MIX.fxBypass,
      metronomeOutput: sanitizeOut(v.metronomeOutput, DEFAULT_NATIVE_MIX.metronomeOutput),
      limiter: typeof v.limiter === 'boolean' ? v.limiter : DEFAULT_NATIVE_MIX.limiter,
      limiterCeilingDb:
        typeof v.limiterCeilingDb === 'number' && Number.isFinite(v.limiterCeilingDb)
          ? Math.max(-30, Math.min(0, v.limiterCeilingDb))
          : DEFAULT_NATIVE_MIX.limiterCeilingDb,
    };
  } catch {
    return { ...DEFAULT_NATIVE_MIX };
  }
}

function writePersistedNativeMix(v: NativeMix): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(LS_NATIVE_MIX, JSON.stringify(v));
  } catch {
    /* quota / private mode — silent */
  }
}

// Clock-out port is rig routing (which interface receives the master clock),
// so it persists across launches independently of any project — same
// reasoning as the native-mix config above.
const LS_MIDI_CLOCK_OUT = 'newspeech.sequencer.midiClockOutPort';

// Stored as a JSON array of destination port names/ids: Sequence broadcasts the
// master clock to EVERY listed port (e.g. Mutant Brain for the rack + Bluebox
// for record-sync). Reads migrate the pre-multi single-string value forward to
// a one-element list so existing installs keep their clock route.
function readPersistedClockOut(): string[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(LS_MIDI_CLOCK_OUT);
    if (!raw) return [];
    if (raw.startsWith('[')) {
      const arr: unknown = JSON.parse(raw);
      return Array.isArray(arr) ? arr.filter((v): v is string => typeof v === 'string') : [];
    }
    return [raw]; // legacy single-port value
  } catch {
    return [];
  }
}

function writePersistedClockOut(v: string[]): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (v.length) localStorage.setItem(LS_MIDI_CLOCK_OUT, JSON.stringify(v));
    else localStorage.removeItem(LS_MIDI_CLOCK_OUT);
  } catch {
    /* quota / private mode — silent */
  }
}

// External-mixer control (the XL3 mixer page): which mixer profile is active
// (see externalMixer.ts presets; null = feature off) and the MIDI output its
// CC goes to (one device, one port). Rig routing like the clock-out port:
// persisted across launches, not in .seq.
const LS_EXTERNAL_MIXER_PORT = 'newspeech.sequencer.externalMixerPort';
// Pre-profile key (when the mixer page was hardwired to the Bluebox). Read as
// a fallback so an existing rig keeps its port across the upgrade.
const LS_EXTERNAL_MIXER_PORT_LEGACY = 'newspeech.sequencer.blueboxPort';
const LS_EXTERNAL_MIXER_PROFILE = 'newspeech.sequencer.externalMixerProfile';
// Explicit "user turned it off" sentinel — distinguishes a deliberate off from
// a missing key, so the legacy-port migration below can't resurrect a profile
// the user disabled.
const EXTERNAL_MIXER_PROFILE_OFF = 'off';

// Live mode: master section off for every song (bus processing runs on
// outboard gear after the rack's sum). Rig setting like the mixer port —
// persisted across launches, never in .seq, so it overrides whatever a
// loaded song's own master bypass says.
const LS_LIVE_MASTER_OFF = 'newspeech.sequencer.liveMasterOff';

function readPersistedLiveMasterOff(): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    return localStorage.getItem(LS_LIVE_MASTER_OFF) === '1';
  } catch {
    return false;
  }
}

function writePersistedLiveMasterOff(v: boolean): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (v) localStorage.setItem(LS_LIVE_MASTER_OFF, '1');
    else localStorage.removeItem(LS_LIVE_MASTER_OFF);
  } catch {
    /* quota / private mode — silent */
  }
}

function readPersistedExternalMixerPort(): string | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    return (
      localStorage.getItem(LS_EXTERNAL_MIXER_PORT) ||
      localStorage.getItem(LS_EXTERNAL_MIXER_PORT_LEGACY) ||
      null
    );
  } catch {
    return null;
  }
}

function writePersistedExternalMixerPort(v: string | null): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (v) localStorage.setItem(LS_EXTERNAL_MIXER_PORT, v);
    else localStorage.removeItem(LS_EXTERNAL_MIXER_PORT);
    localStorage.removeItem(LS_EXTERNAL_MIXER_PORT_LEGACY);
  } catch {
    /* quota / private mode — silent */
  }
}

function readPersistedExternalMixerProfile(): string | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const v = localStorage.getItem(LS_EXTERNAL_MIXER_PROFILE);
    if (v === EXTERNAL_MIXER_PROFILE_OFF) return null;
    if (v) return v;
    // Migration: a machine with a legacy bluebox port configured was using the
    // bluebox profile by definition — default it in so the rig keeps working.
    return readPersistedExternalMixerPort() ? 'bluebox' : null;
  } catch {
    return null;
  }
}

function writePersistedExternalMixerProfile(v: string | null): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(LS_EXTERNAL_MIXER_PROFILE, v ?? EXTERNAL_MIXER_PROFILE_OFF);
  } catch {
    /* quota / private mode — silent */
  }
}

// External-clock follow is rig routing too: whether Sequence is the clock
// master ('internal') or slaves to an external master ('external'), and which
// input port carries that master's clock. Persisted across launches, not in
// .seq — same reasoning as the clock-out / external-mixer ports above.
const LS_SYNC_SOURCE = 'newspeech.sequencer.syncSource';
const LS_MIDI_CLOCK_IN = 'newspeech.sequencer.midiClockInPort';

function readPersistedSyncSource(): 'internal' | 'external' {
  if (typeof localStorage === 'undefined') return 'internal';
  try {
    return localStorage.getItem(LS_SYNC_SOURCE) === 'external' ? 'external' : 'internal';
  } catch {
    return 'internal';
  }
}

// Whether the external master's Start/Stop drive Sequence's transport. Off =
// tempo only: Sequence starts on its own Play (on the master's next bar) and
// keeps running through the master's Stop. Default on. Persisted like the rest
// of the clock routing.
const LS_CLOCK_FOLLOW_TRANSPORT = 'newspeech.sequencer.clockFollowTransport';

function readPersistedClockFollowTransport(): boolean {
  if (typeof localStorage === 'undefined') return true;
  try {
    return localStorage.getItem(LS_CLOCK_FOLLOW_TRANSPORT) !== '0';
  } catch {
    return true;
  }
}

function writePersistedClockFollowTransport(v: boolean): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (v) localStorage.removeItem(LS_CLOCK_FOLLOW_TRANSPORT);
    else localStorage.setItem(LS_CLOCK_FOLLOW_TRANSPORT, '0');
  } catch {
    /* quota / private mode — silent */
  }
}

function writePersistedSyncSource(v: 'internal' | 'external'): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (v === 'external') localStorage.setItem(LS_SYNC_SOURCE, v);
    else localStorage.removeItem(LS_SYNC_SOURCE);
  } catch {
    /* quota / private mode — silent */
  }
}

// MIDI thru: one input played straight out one output (midi.rs, the thru
// section), e.g. Ableton on another Mac over a network session → the rack's
// bus port. Rig routing, persisted per machine like the clock ports, not in .seq.
const LS_MIDI_THRU_IN = 'newspeech.sequencer.midiThruIn';
const LS_MIDI_THRU_OUT = 'newspeech.sequencer.midiThruOut';
// The record input's channels 1-8 play melodic tracks 1-8 (see midiRecByChannel).
// Rig routing too: it says what is plugged in, not what the song is.
const LS_MIDI_REC_INPUT = 'newspeech.sequencer.midiRecInputPort';
const LS_MIDI_REC_BY_CHANNEL = 'newspeech.sequencer.midiRecByChannel';

function readPersistedString(key: string): string | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    return localStorage.getItem(key) || null;
  } catch {
    return null;
  }
}

function writePersistedString(key: string, v: string | null): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (v) localStorage.setItem(key, v);
    else localStorage.removeItem(key);
  } catch {
    /* quota / private mode — silent */
  }
}

function readPersistedClockIn(): string | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    return localStorage.getItem(LS_MIDI_CLOCK_IN) || null;
  } catch {
    return null;
  }
}

function writePersistedClockIn(v: string | null): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (v) localStorage.setItem(LS_MIDI_CLOCK_IN, v);
    else localStorage.removeItem(LS_MIDI_CLOCK_IN);
  } catch {
    /* quota / private mode — silent */
  }
}

export const DEFAULT_TRACK_MIDI: TrackMidi = {
  channel: 0,
  portName: null,
  program: null,
  bankMSB: null,
  bankLSB: null,
  note: null,
};

// snapshot factory defaults from an instrument id into a track midi config
export function snapshotInstrumentMidi(instrumentId: string): TrackMidi {
  const inst = getInstrument(instrumentId);
  if (!inst) return { ...DEFAULT_TRACK_MIDI };
  return {
    channel: inst.channel,
    portName: inst.portName,
    program: inst.program,
    bankMSB: inst.bankMSB,
    bankLSB: inst.bankLSB,
    note: inst.fixedNote,
  };
}

export const PAGE_SIZE = 16;
export const NUM_PAGES = 4;
export const BANK_SLOT_COUNT = 16;

export interface BankMacros {
  density: number;
  chaos: number;
  motion: number;
  drift: number;
  tension: number;
  // Global chord-voicing openness (0..1). 0 = authored voicing untouched;
  // higher opens/inverts the chord then stacks diatonic color tones. See
  // applyVoicingMacro in audio/chords.ts.
  voicing: number;
}

// Bank kind — scene banks are full-length musical sections (dwell governed
// by the ghost's global min/max); transition banks are 1–2 bar inserts
// (drum-mute turnarounds, breakdowns, etc.) that the ghost exits fast.
// Last two pad slots (14, 15) default to 'transition' on new snapshots;
// kind is the authority once set so a user can still snap a scene to those
// slots if they want.
export type BankKind = 'scene' | 'transition';

export interface BankSlot {
  tracks: Track[];
  macros: BankMacros;
  kind: BankKind;
  // The compose recipe that generated this bank (legacy — the generator was
  // removed 2026-07-06; slots in older .seq files still carry the tag). Used
  // by the ghost for per-recipe dwell ranges and same-recipe avoidance.
  // Optional: user-saved banks (snapBank) don't have a recipe, in which case
  // the ghost falls back to its global dwell range and any pick is valid.
  recipe?: string;
  // Cached Ghost entropy (0..1). Computed when the slot is written
  // (snapshotBank) and round-tripped in `.seq`. Optional
  // so old saves without the field still load — hydrator recomputes from
  // tracks/macros on load if missing.
  entropy?: number;
  // Per-bank dwell override (bars). When set, ghost uses this exact value
  // instead of recipe-derived or scene-length-aware dwell. Lets the user
  // pin specific banks to specific durations regardless of scene context.
  // Undefined = automatic.
  dwellBars?: number;
}

// A composition's per-scene snapshot — captures everything that should
// swap as a unit when transitioning between scenes. Tracks include voice
// assignments + per-track mix knobs (which DO load fresh at scene swap,
// unlike bank swap which preserves "band identity"). Banks are the full
// 16-slot palette for that scene. Macros + sceneGraph drive ghost
// behavior within that scene.
//
// Master FX (saturation/glitch/reverb/tape), BPM, scale, rootNote stay
// global across scenes — per user [[project_scene_session]] direction
// 2026-05-20 ("FX stays global").
export interface Scene {
  name?: string;
  tracks: Track[];
  banks: (BankSlot | null)[];
  activeBank: number | null;
  macros: BankMacros;
  sceneGraph: SceneGraphConfig;
}

export const COMPOSITION_SLOT_COUNT = 8;

export interface Composition {
  scenes: (Scene | null)[];
  activeScene: number | null;
  // Bar-boundary queued scene swap — mirrors pendingBank for banks.
  // Cleared on commit, on transport stop, and on explicit disarm. UI
  // pulses the pending slot until commit lands.
  pendingScene: number | null;
  // When true, composition stops after the last scene's shape completes
  // (vs. looping back to scene 0). Mirrors the "defined ending" framing
  // for piece-shaped compositions.
  endsAfterLast: boolean;
}

// Song = one composition as it sits in a Performance slot. Captures
// everything that changes between songs in a set: the full composition
// (scenes + ordering + endsAfterLast), the bank palette behind those
// scenes, the live tracks, macros, sceneGraph, and the song-level
// globals (bpm / rootNote / scale / lfos / effects and master). Effects are
// shared by a song's scenes ([[project_scene_session]]) but not by the songs of
// a set. Mix routing, the output limiter, the live master bypass and the MIDI
// out stay with the rig.
export interface Song {
  name?: string;
  tracks: Track[];
  banks: (BankSlot | null)[];
  activeBank: number | null;
  macros: BankMacros;
  sceneGraph: SceneGraphConfig;
  scenes: (Scene | null)[];
  activeScene: number | null;
  endsAfterLast: boolean;
  bpm: number;
  rootNote: number;
  scale: Scale;
  lfos: LFO[];
  // The song's own effects, as its .seq saves them. Absent on songs from old
  // embedded sets, which never stored any: those play through what is loaded.
  fx?: SongFx;
  // Song-mode linear arrangement (2026-07-06). Optional so songs snapped
  // before the field existed still apply; absent = empty arrangement.
  arrangement?: Arrangement;
}

// Everything a .seq stores about effects. The loop and noise units keep their
// knobs in audio modules, so those two travel as raw blocks.
export type SongFx = Pick<
  SequencerState,
  'tape' | 'glitch' | 'reverb' | 'delay' | 'saturation' | 'master' | 'channelStrips'
> & Partial<SongUnits>;

export const PERFORMANCE_SLOT_COUNT = 8;

export interface Performance {
  name?: string;
  // The .seqset this was opened from or last saved to: where "save set" writes.
  // Session only, never in the file. Absent = ask.
  setPath?: string | null;
  songs: (Song | null)[];
  // Slot-aligned .seq file references (2026-07-06). A `.seqset` stores ONLY
  // these paths — songs resolve fresh from disk at set load, so editing a
  // .seq updates every set that references it. Slots snapped in-session get
  // their path from the bound document (save-first gate in the dialog).
  songPaths: (string | null)[];
  activeSong: number | null;
  // Bar-boundary queued song swap, with optional tail-out gap before the
  // snap lands. While `pendingSong` is set and `tailOutBarsRemaining > 0`,
  // the scheduler stops emitting fresh triggers so existing voices ring
  // out cleanly; when the count reaches 0 we applySong atomically.
  pendingSong: number | null;
  tailOutBarsRemaining: number;
  // How many bars of tail-out gap to insert before snapping to a queued
  // song. 0 = atomic swap on next bar boundary (same as scene swap).
  tailOutBars: number;
  // Walk the set: when a written song (song mode) reaches its end, go on to
  // the next filled slot by itself, after the tail-out. No song loops while
  // the set walks: each plays one pass and the set ends after the last. Off = every
  // song stays until the player picks another (the default, and how a set
  // behaved before 0.32.0). Saved in the .seqset.
  autoAdvance?: boolean;
}

export const DEFAULT_PERFORMANCE: Performance = {
  songs: Array.from({ length: PERFORMANCE_SLOT_COUNT }, () => null),
  songPaths: Array.from({ length: PERFORMANCE_SLOT_COUNT }, () => null),
  activeSong: null,
  pendingSong: null,
  tailOutBarsRemaining: 0,
  tailOutBars: 2,
};

// --- Song mode / linear arrangement -------------------------------------
// An authored linear timeline that OVERRIDES the autonomous advancement
// (composition scene-advance + ghost bank rotation) when active. Each row
// addresses a fully-qualified pattern: scene (0–7, shown A–H) + bank (0–15,
// shown 1–16) = "B3". `bars` = how long the row holds before advancing.
// `mutes` = trackIds suppressed for this row as a NON-DESTRUCTIVE overlay
// (combined with track.mute at dispatch; the authored pattern is never
// edited). The ghost's performance layer (density/mutation) keeps running on
// top; only the bank/scene CHOICE is taken over. See [[project_song_mode]].
export interface ArrangementRow {
  scene: number; // 0..COMPOSITION_SLOT_COUNT-1
  bank: number; // 0..BANK_SLOT_COUNT-1
  bars: number; // hold duration before advancing (deterministic — drives the show timeline)
  mutes: string[]; // suppressed trackIds (overlay)
}

export interface Arrangement {
  rows: ArrangementRow[];
  active: boolean; // song mode engaged — arrangement drives advancement
  cursor: number; // current row during playback — LEADS by a bar (set at queue time)
  // What the UI highlights: the row whose pattern is actually playing. Updated
  // when a queued swap COMMITS, so the playhead tracks the audible change
  // rather than the one-bar-ahead queue. The engine reads `cursor`; the screen
  // reads `displayCursor`.
  displayCursor: number;
  cursorStartStep: number; // globalStep the current row began (for elapsed-bar math)
  loop: boolean; // loop to row 0 after the last row (vs. STOP at the end)
  // Set the bar the last row finishes (loop off): gates that boundary bar's
  // emission so the song doesn't restate its final downbeat, while a deferred
  // stop tears down the transport. Cleared on play-start. Runtime-only.
  pendingEnd: boolean;
}

// Row a song run starts on: the section loop's start when one is set and
// still inside the song, else row 0.
export function arrangementStartRow(s: {
  arrangement: Arrangement;
  arrangementRange: { start: number; end: number | null } | null;
}): number {
  const r = s.arrangementRange;
  return r && r.start >= 0 && r.start < s.arrangement.rows.length ? r.start : 0;
}

export const DEFAULT_ARRANGEMENT: Arrangement = {
  rows: [],
  active: false,
  cursor: 0,
  displayCursor: 0,
  cursorStartStep: 0,
  loop: true,
  pendingEnd: false,
};

// Toast for user-facing app notifications. Surface for: recording finalize
// confirmation + error reporting (silent failures = lost takes the user
// didn't know about). Kept generic enough to grow other event sources.
//   kind: success auto-dismisses after AUTO_DISMISS_MS in the Toast
//         component; error is sticky until manually closed.
//   revealPath: optional Tauri-only path to open in Finder on click.
export interface Toast {
  id: string;
  kind: 'success' | 'error';
  text: string;
  revealPath?: string;
  createdAt: number;
}

// Ghost picker rationale entry — one record per bank change, autonomous
// or manual. Lives in the store as a small ring buffer so GhostDebug can
// render the recent decision history (datafeed framing per
// [[project_ghost_overlay]]). Transient — not persisted in `.seq`.
//
// Two kinds:
//   'auto' — ghost picker fired; captures full context (target curve
//     value, winner entropy, delta, candidate pool, shape phase).
//   'manual' — user-driven swap (click, blank-start) where the rich
//     context doesn't apply. Still captures globalStep + slot so the
//     log shows EVERY change in order. applyBankSlot dedupes against
//     a recent auto entry for the same slot so an auto pick that
//     reaches commit doesn't get a duplicate manual entry.
export type GhostPickLogEntry =
  // Bank-change logging is two-stage. `auto` / `manual` are QUEUE-stage
  // entries pushed when pendingBank is set; `commit` is the COMMIT-stage
  // entry pushed by applyBankSlot when the bank actually swaps audibly.
  // For an auto pick: auto → commit (rich rationale at queue, "active"
  // at commit). For a manual click while playing: manual → commit. For a
  // manual click while stopped: just commit (queueBank → applyBankSlot
  // fires inline, no queue stage to log).
  | {
      kind: 'auto';
      globalStep: number;
      slot: number;
      shape: 'sustain' | 'build' | 'arc' | 'wave' | 'decay';
      phase: number;
      target: number;
      pickedEntropy: number;
      deltaFromTarget: number;
      candidateCount: number;
    }
  | {
      kind: 'manual';
      globalStep: number;
      slot: number;
      // 12-char hex nonce, generated at push time. Split into three 4-char
      // chunks at render time so manual rows fill the same visual column
      // width as auto rows. Purely cosmetic — datafeed framing.
      nonce: string;
    }
  | {
      kind: 'commit';
      globalStep: number;
      slot: number;
      // 'auto' if a recent auto entry queued this swap, else 'manual'.
      trigger: 'auto' | 'manual';
      // Filled by tickBar AFTER the dwell roll lands. Indicates how many
      // bars ghost will hold this bank before considering the next pick.
      dwellBars?: number;
    }
  | {
      kind: 'shape';
      globalStep: number;
      from: 'sustain' | 'build' | 'arc' | 'wave' | 'decay';
      to: 'sustain' | 'build' | 'arc' | 'wave' | 'decay';
    }
  | { kind: 'ghost'; globalStep: number; enabled: boolean }
  | { kind: 'transport'; globalStep: number; playing: boolean }
  // Pre-filled startup-sequence rows + future system messages. Rendered
  // with the same hex-chunk styling as manual entries so the log isn't
  // empty on first launch. Pure flavor — no semantic meaning.
  | { kind: 'system'; globalStep: number; label: string; nonce: string }
  // Step placement — pushed when a step is turned ON via toggleStep.
  // Captures track/step coords + the step's velocity as the numerical
  // value. Step-off toggles are not logged (placement, not removal).
  | {
      kind: 'step';
      globalStep: number;
      track: number;
      step: number;
      value: number;
    }
  | {
      kind: 'scene';
      globalStep: number;
      slot: number;
    };

// Each bank swap now produces TWO log entries (queue stage + commit
// stage), so the limit was raised from 16 → 24 to keep the GhostDebug
// overlay showing the same effective number of swaps.
export const GHOST_PICK_LOG_LIMIT = 24;

function ghostPickLabel(entry: GhostPickLogEntry): string {
  switch (entry.kind) {
    case 'auto':
      return `ghost · pattern ${entry.slot} · ent ${entry.pickedEntropy.toFixed(2)}`;
    case 'manual':
      return `pattern ${entry.slot} · queued`;
    case 'commit':
      return `pattern ${entry.slot} · active`;
    case 'shape':
      return `shape ${entry.from} → ${entry.to}`;
    case 'ghost':
      return `ghost ${entry.enabled ? 'on' : 'off'}`;
    case 'transport':
      return `transport ${entry.playing ? 'play' : 'stop'}`;
    case 'system':
      return entry.label;
    case 'step':
      return `place t${entry.track} s${entry.step} v${entry.value.toFixed(2)}`;
    case 'scene':
      return `scene ${entry.slot}`;
  }
}

// Ghost scene-graph config. `shape` + `phaseLength` drive the entropy-aware
// picker introduced 2026-05-20:
//   sustain — no target; picker zig-zags around current entropy
//   build   — target ramps low→high over phaseLength bars, then holds high
//   arc     — target curves low→high→low (sin), one full arc over phaseLength
//   wave    — target oscillates as sin with phaseLength = period (loops)
//   decay   — target ramps high→low over phaseLength bars, then holds low
// `phaseLength` interpretation depends on shape (full duration for
// build/arc/decay; one full oscillation period for wave; ignored for sustain).
// transitionBars lerps the 5 global macros from the previous bank's effective
// values to the new bank's saved values over N bars at the start of each
// scene; 0 = atomic snap.
export type SceneShape = 'sustain' | 'build' | 'arc' | 'wave' | 'decay';

export const SCENE_SHAPES: SceneShape[] = ['sustain', 'build', 'arc', 'wave', 'decay'];

export type BankOrderMode = 'entropy' | 'sequence';

export interface SceneGraphConfig {
  enabled: boolean;
  minBars: number;
  maxBars: number;
  transitionBars: number;
  shape: SceneShape;
  phaseLength: number;
  // 'entropy' (default): ghost picks banks via shape curve + entropy
  // delta + slot-distance bias. 'sequence': ghost walks filled scene
  // banks in slot order, wrapping at the end. Same-recipe avoidance +
  // entropy weighting are skipped — slot order is the user's authored
  // intent. Shape + phase still drive density envelope independent of
  // picker mode.
  bankOrderMode: BankOrderMode;
}

export const DEFAULT_SCENE_GRAPH: SceneGraphConfig = {
  enabled: false,
  minBars: 8,
  maxBars: 24,
  transitionBars: 4,
  shape: 'arc',
  phaseLength: 128,
  bankOrderMode: 'entropy',
};

export interface SequencerState {
  bpm: number;
  rootNote: number;
  scale: Scale;
  tracks: Track[];
  lfos: LFO[];
  selectingLFO: number | null;
  globalStep: number;
  // Phase reference for per-track step math. Reset to current globalStep on
  // every bank swap so each scene's tracks start at their own step 0 — needed
  // for polyrhythmic content where length-N tracks would otherwise pick up
  // mid-cycle at swap moments (the math is `globalStep % length`, which only
  // lands on 0 at bar boundaries for length 16).
  sceneStartStep: number;
  playing: boolean;
  editMode: EditMode;
  screenMode: ScreenMode;
  midiOutDeviceId: string | null;
  // MIDI clock-out destinations (Sequence is the rig clock master). The app
  // emits 24-PPQN clock + Start/Stop to EVERY listed output port; empty =
  // clock off. Multiple destinations let one Start downbeat drive the rack
  // (Mutant Brain) and arm the Bluebox record-sync at once. Persisted to
  // localStorage as rig routing that survives launches — deliberately NOT
  // baked into .seq files, which carry musical content, not interface config.
  midiClockOutPorts: string[];
  setMidiClockOutPorts: (ports: string[]) => void;
  // Clock-follow: 'internal' = Sequence is the master (default, emits clock).
  // 'external' = slave to an external master on `midiClockInPort` — its tempo
  // drives the scheduler and its Start/Stop drive transport; clock-OUT is
  // suppressed to avoid feedback. Rig routing, persisted, not in .seq.
  syncSource: 'internal' | 'external';
  setSyncSource: (src: 'internal' | 'external') => void;
  clockFollowTransport: boolean;
  setClockFollowTransport: (on: boolean) => void;
  // Input port whose system-realtime stream drives the follow. Single port
  // (only a master sends clock); null = nothing drives sync.
  midiClockInPort: string | null;
  setMidiClockInPort: (port: string | null) => void;
  // MIDI thru: this input's channel messages go straight out midiThruOut
  // (clock and transport excepted; Sequence's own clock covers those). Both
  // set = on. Rig routing, persisted, not in .seq.
  midiThruIn: string | null;
  midiThruOut: string | null;
  setMidiThruIn: (port: string | null) => void;
  setMidiThruOut: (port: string | null) => void;
  // True once the tempo tracker has locked onto the incoming clock. Lives in
  // the store (not module state) so the UI indicator is reactive and immune to
  // HMR module-instance drift. Transient — not persisted.
  clockFollowLocked: boolean;
  setClockFollowLocked: (locked: boolean) => void;
  // Follow mode: Play was pressed and Sequence waits for the master's next bar
  // to start (clockFollow.ts launchAtNextBar). Runtime only, not persisted.
  clockFollowLaunchPending: boolean;
  setClockFollowLaunchPending: (pending: boolean) => void;
  // External-mixer control (XL3 mixer page): active profile id (null = off)
  // and the MIDI output the mixer CC goes to.
  externalMixerProfileId: string | null;
  setExternalMixerProfileId: (id: string | null) => void;
  externalMixerPort: string | null;
  setExternalMixerPort: (port: string | null) => void;
  // Global live-mode master off (see LS_LIVE_MASTER_OFF).
  liveMasterOff: boolean;
  setLiveMasterOff: (off: boolean) => void;
  viewSection: TrackSection;
  density: number;
  chaos: number;
  motion: number;
  drift: number;
  tension: number;
  voicing: number;
  freeze: boolean;
  // Recorder arm state. The audio recorder (`audio/recorder.ts`) subscribes
  // to the store and records when `armed && playing`. Auto-disarms when a
  // take finalizes — one explicit arm per take.
  armed: boolean;
  setArmed: (v: boolean) => void;
  toggleArmed: () => void;
  // Count-in toggle. When true, `togglePlayback` schedules one bar of
  // quarter-note clicks before the scheduler's first step. Session-only;
  // not persisted to .seq.
  clickIn: boolean;
  setClickIn: (v: boolean) => void;
  toggleClickIn: () => void;
  // Universal metronome toggle. When true, the scheduler plays the same click
  // voice as the count-in on every beat (accented on the bar downbeat) for as
  // long as transport runs. Native path uses SECTION_NONE so it stays OUT of
  // recordings (unlike the count-in). Session-only; not persisted to .seq.
  // Sample kits scanned + manifests registered (engine/boot.ts). Gates the
  // splash and the bootDone-dependent engine installs in App.tsx.
  bootDone: boolean;
  setBootDone: (v: boolean) => void;
  metronome: boolean;
  setMetronome: (v: boolean) => void;
  toggleMetronome: () => void;
  // Recording mode toggle ("multi"). Off = a single combined "quick mix" WAV.
  // On = the full stems suite (master + fx + reverb + delay bus WAVs + one
  // dry WAV per track), native-only. See nativeRecorder.ts / audio.rs.
  multitrack: boolean;
  setMultitrack: (v: boolean) => void;
  toggleMultitrack: () => void;
  tape: TapeParams;
  setTape: (patch: Partial<TapeParams>) => void;
  glitch: GlitchParams;
  setGlitch: (patch: Partial<GlitchParams>) => void;
  reverb: ReverbParams;
  setReverb: (patch: Partial<ReverbParams>) => void;
  delay: DelayParams;
  setDelay: (patch: Partial<DelayParams>) => void;
  nativeMix: NativeMix;
  setNativeMix: (patch: Partial<NativeMix>) => void;
  saturation: SaturationParams;
  setSaturation: (patch: Partial<SaturationParams>) => void;
  master: MasterParams;
  setMaster: (patch: Partial<MasterParams>) => void;
  setMasterPreset: (name: string) => void;
  // Channel strips (per track SLOT, saved in the .seq outside Track so bank
  // swaps never change the mix). A missing entry = flat.
  channelStrips: Record<string, ChannelStrip>;
  setEqBand: (trackId: string, band: number, patch: Partial<EqBand>) => void;
  setStripBypass: (trackId: string, bypass: boolean) => void;
  setFat: (trackId: string, patch: Partial<FatSettings>) => void;
  setComp: (trackId: string, patch: Partial<CompSettings>) => void;
  setChannelStrips: (strips: Record<string, ChannelStrip>) => void;
  setDensity: (v: number) => void;
  setChaos: (v: number) => void;
  setMotion: (v: number) => void;
  setDrift: (v: number) => void;
  setTension: (v: number) => void;
  setVoicing: (v: number) => void;
  setFreeze: (v: boolean) => void;
  toggleFreeze: () => void;
  setViewSection: (section: TrackSection) => void;
  setMidiOutDeviceId: (id: string | null) => void;
  setTrackSource: (trackId: string, source: TrackSource) => void;
  applyPreset: (presetId: string) => void;
  initProject: () => void;
  fireAllProgramChanges: () => void;
  setTrackMidi: (trackId: string, patch: Partial<TrackMidi>) => void;
  fireTrackProgram: (trackId: string) => void;
  setEditMode: (mode: EditMode) => void;
  setScreenMode: (mode: ScreenMode) => void;
  selectedStep: StepSelection | null;
  setSelectedStep: (sel: StepSelection | null) => void;
  tieAnchor: StepSelection | null;
  setTieAnchor: (sel: StepSelection | null) => void;
  // The step the mouse is currently over (hover-capable devices only). Drives
  // the MIDI-keyboard WRITE target while stopped: a played note lands on the
  // hovered step. Cursor off the grid → null → monitor-only (no write). Kept
  // separate from selectedStep/tieAnchor on purpose — hover must NOT move the
  // inspector/roll focus or change the monitored channel.
  hoveredStep: StepSelection | null;
  setHoveredStep: (sel: StepSelection | null) => void;
  // Sticky channel focus for the ROLL screen — the track the piano roll
  // follows. Set when a step is selected/pinned (below); held when nothing is
  // hovered so the roll doesn't snap away. null → fall back to first melodic.
  focusedTrackId: string | null;
  setFocusedTrackId: (id: string | null) => void;
  setLFODepth: (id: number, depth: number) => void;
  setLFOShape: (id: number, shape: LFOShape) => void;
  toggleLFODestination: (id: number, destination: LFODestination) => void;
  clearLFODestinations: (id: number) => void;
  setSelectingLFO: (id: number | null) => void;
  setBpm: (bpm: number) => void;
  setRootNote: (midi: number) => void;
  setScale: (scale: Scale) => void;
  toggleStep: (trackId: string, index: number) => void;
  setStepPitch: (trackId: string, index: number, pitch: number) => void;
  setStepSliceRandom: (trackId: string, index: number, on: boolean) => void;
  setStepVelocity: (trackId: string, index: number, velocity: number) => void;
  setStepOn: (trackId: string, index: number, on: boolean) => void;
  setStepProbability: (trackId: string, index: number, probability: number) => void;
  setStepRatchet: (trackId: string, index: number, ratchet: number) => void;
  setStepMicroTiming: (trackId: string, index: number, microTiming: number) => void;
  setStepGate: (trackId: string, index: number, gate: number) => void;
  setStepTie: (trackId: string, index: number, tied: boolean) => void;
  setStepChordVoicing: (trackId: string, index: number, voicing: ChordVoicing | undefined) => void;
  setStepAccumulator: (trackId: string, index: number, cfg: AccumulatorCfg | undefined) => void;
  setTrackDefaultChordVoicing: (trackId: string, voicing: ChordVoicing) => void;
  setTrackPitchInterp: (trackId: string, pitchInterp: PitchInterp) => void;
  setTrackOctave: (trackId: string, octave: number) => void;
  setTrackMutation: (trackId: string, mutation: number) => void;
  setTrackGain: (trackId: string, gain: number) => void;
  setTrackFxSend: (trackId: string, fxSend: number) => void;
  setTrackPan: (trackId: string, pan: number) => void;
  setTrackFilterCutoff: (trackId: string, cutoff: number) => void;
  setTrackFilterResonance: (trackId: string, resonance: number) => void;
  setTrackRate: (trackId: string, rate: StepRate) => void;
  // Locked = Ghost leaves the track alone. `everywhere` sets it in every
  // pattern and scene, not only the one on screen.
  setTrackLockTiming: (trackId: string, lock: boolean, everywhere?: boolean) => void;
  setTrackRowRatchet: (trackId: string, rowRatchet: number) => void;
  setTrackArpOn: (trackId: string, on: boolean) => void;
  setTrackOutput: (trackId: string, output: TrackOutput) => void;
  clearTrack: (trackId: string) => void;
  commitMutationOverlay: () => void;
  setTrackMute: (trackId: string, mute: boolean) => void;
  setTrackSolo: (trackId: string, solo: boolean) => void;
  // MIDI recording — `inputArmed` is per-track. Melodic arm is single-target
  // (the MIDI keyboard records one melodic track); drum arm is multi (the
  // Launchpad drum page records many channels at once). Armed + playing
  // records-while-monitoring; armed + stopped monitors only (so play-along
  // without recording = arm + don't run transport). Monitoring also comes from
  // the Launchpad keyboard page, which tracks the selected step's voice —
  // that's why the old monitor-only `inputLive` toggle was dropped. The drum
  // page's top-row arms drive this same flag, so the per-track record dot in the
  // app UI lights up. midiRecInputPort gates which device's note-on messages
  // reach the recorder; null = recording off entirely. Persisted per machine,
  // not in .seq: opening a song or a set keeps the input.
  setTrackInputArmed: (trackId: string, armed: boolean) => void;
  midiRecInputPort: string | null;
  setMidiRecInputPort: (port: string | null) => void;
  // On: notes on the record input's channels 1-8 go to melodic tracks 1-8
  // (TELEX's PLAYER parts, each on a track of its own); channels 9-16 still
  // play the active track (the keyboard). Off: every channel plays the active track.
  midiRecByChannel: boolean;
  setMidiRecByChannel: (on: boolean) => void;
  // Document binding — which .seq file on disk the working state belongs to.
  // songTitle is authored state (serialized into the .seq as `name`); docPath
  // and docDirty are session-only. Dirty is computed in state/document.ts by
  // re-exporting and comparing against the last-saved bytes, so playback churn
  // (bank swaps folding live state back) never false-positives. Song switches
  // and init clear docPath — the working state no longer IS that file.
  songTitle: string | null;
  // Counts songs put in place from a set. The engine keeps the outgoing song's
  // reverb and delay ringing when it moves (paramPush). Runtime only.
  songSwaps: number;
  setSongTitle: (name: string | null) => void;
  docPath: string | null;
  docDirty: boolean;
  // "Unsaved instruments" prompt. Set by saveProject when voice edits are
  // pending (saveSong: true — the gate: a .seq saved over unsaved edits plays
  // stock instruments anywhere this machine's localStorage isn't) or by the
  // header badge (saveSong: false — plain bulk save). null = closed.
  instrumentGate: { as: boolean; saveSong: boolean } | null;
  // EDIT / PERFORM (see WorkMode). Session-only; the app opens in EDIT.
  // UI goes through state/workMode.ts, which also covers the loop/noise units.
  workMode: WorkMode;
  written: WrittenSong | null;
  setWorkMode: (mode: WorkMode) => void;
  setTrackLength: (trackId: string, length: number) => void;
  setTrackPage: (trackId: string, page: number) => void;
  setTrackEuclidean: (trackId: string, partial: Partial<EuclideanParams>) => void;
  setGlobalStep: (step: number) => void;
  setPlaying: (playing: boolean) => void;
  banks: (BankSlot | null)[];
  activeBank: number | null;
  pendingBank: number | null;
  snapBank: (i: number) => void;
  // source='auto' when called by the ghost picker — suppresses the
  // manual queue-stage log entry (ghost has already pushed its own
  // richer 'auto' entry with rationale).
  queueBank: (i: number, source?: 'auto' | 'manual') => void;
  clearBank: (i: number) => void;
  moveBank: (from: number, to: number) => void;
  startBlankBank: (i: number) => void;
  setBankDwell: (i: number, bars: number | null) => void;
  // atGlobalStep is the scheduler's currentStep at swap time. Caller passes
  // the scheduler globalStep parameter rather than letting the store read
  // its own (potentially-lagging audible-step) globalStep — the dispatch's
  // sceneStep math is keyed off the SCHEDULED step, not the audible step.
  commitPendingBank: (atGlobalStep: number) => void;
  // Composition layer — list of Scenes plus the active scene index.
  // Scene swap loads everything per-scene fresh (tracks/banks/macros/
  // sceneGraph) while keeping master FX + tempo + scale truly global.
  composition: Composition;
  snapScene: (i: number) => void;
  // source='ghost' skips the auto-save snap-back of the outgoing scene
  // (used by the autonomous advance so a performance doesn't bake runtime
  // mutations into the saved composition). Defaults to 'manual'.
  loadScene: (i: number, source?: 'manual' | 'ghost') => void;
  clearScene: (i: number) => void;
  commitPendingScene: (atGlobalStep: number) => void;
  // --- Song mode / arrangement ---
  arrangement: Arrangement;
  // Cross-scene arrangement engagement carries the target bank through the
  // scene commit (applyScene resets activeBank to the scene's default), landed
  // by commitPendingScene immediately after the scene applies.
  pendingArrangementBank: number | null;
  // Section loop for composing: play starts at row `start`; with `end` set the
  // song wraps from row `end` back to `start`; with `end` null it plays on
  // from `start` as authored. Runtime-only — never saved, cleared when another
  // song loads, so a reopened song always runs top to bottom.
  arrangementRange: { start: number; end: number | null } | null;
  setArrangementRange: (range: { start: number; end: number | null } | null) => void;
  setArrangementActive: (active: boolean) => void;
  addArrangementRow: () => void;
  removeArrangementRow: (idx: number) => void;
  moveArrangementRow: (idx: number, dir: number) => void;
  setArrangementRow: (idx: number, patch: Partial<ArrangementRow>) => void;
  toggleArrangementRowMute: (idx: number, trackId: string) => void;
  // Copy one track's pattern (steps, length, rate, instrument) from the bank
  // `fromRow` plays into the bank `toRow` plays, and unmute it on `toRow`.
  // Writes the BANK, so every row on that bank and the main grid get it. Rows
  // on the same bank just get the unmute.
  copyArrangementTrack: (fromRow: number, toRow: number, trackId: string) => void;
  setArrangementCursor: (cursor: number, cursorStartStep: number) => void;
  setArrangementDisplayCursor: (displayCursor: number) => void;
  setArrangementPendingEnd: (pendingEnd: boolean) => void;
  // Project a row's authored mute mask onto the actual channel mutes
  // (track.mute) — the mask IS the live mute state for that row's playthrough.
  applyArrangementRowMutes: (rowIdx: number) => void;
  // Land the leading `cursor` onto the screen (`displayCursor`) and apply its
  // mute overlay. commitPendingBank/Scene already do this WHEN a bank/scene
  // swap commits — this is the catch-all for rows that DON'T swap (same
  // scene+bank, mute-only variations), where no pending swap exists to ride.
  // Idempotent: no-op when displayCursor already tracks cursor.
  commitArrangementRow: () => void;
  setArrangementLoop: (loop: boolean) => void;
  engageArrangementTarget: (sceneIdx: number, bankIdx: number) => void;
  moveScene: (from: number, to: number) => void;
  setCompositionEndsAfterLast: (v: boolean) => void;
  // Insert a Scene snapshot (typically built via parseSceneFromSeq from
  // an external `.seq` file) into the next empty composition slot.
  // Returns the assigned slot index, or null when all slots are full.
  importScene: (scene: Scene) => number | null;
  // Performance layer — slots of Songs (full compositions). Click load
  // queues a swap that lands after the configured tail-out gap; the
  // entire piece (tracks + banks + scenes + bpm + key + scale + LFOs)
  // swaps atomically when the gap elapses.
  performance: Performance;
  snapSong: (i: number) => void;
  loadSong: (i: number) => void;
  // Immediate atomic song swap while playing — no tail-out gap. Used by
  // the ghost's autonomous set advance so song N hands directly to N+1
  // on the bar boundary (the outgoing song's texture voices fade over
  // the new song via a separate fadeTextures call). atGlobalStep is the
  // scheduler's scheduled step (not the lagging store globalStep).
  swapSongImmediate: (i: number, atGlobalStep: number) => void;
  clearSong: (i: number) => void;
  // Bind (or clear) a slot's .seq file reference — the disk identity a
  // `.seqset` persists for this slot.
  setSongPath: (i: number, path: string | null) => void;
  moveSong: (from: number, to: number) => void;
  commitPendingSong: (atGlobalStep: number) => void;
  tickPerformanceTailOut: () => void;
  setPerformanceTailOutBars: (bars: number) => void;
  setPerformanceAutoAdvance: (on: boolean) => void;
  // The set's own advance at a song's end: queue the swap behind the
  // tail-out like loadSong, but without saving the outgoing song's live
  // state into its slot (a run-through must not bake drift into the songs).
  queueSongAuto: (i: number) => void;
  setPerformanceName: (name: string) => void;
  setSongName: (i: number, name: string) => void;
  importSong: (song: Song, path?: string | null) => number | null;
  // Replace the entire performance container (used when loading a
  // `.seqset` file). Caller passes an already-hydrated Performance —
  // hydration logic lives in persist.ts to keep store free of JSON
  // parsing concerns.
  replacePerformance: (performance: Performance) => void;
  // Ghost — persisted config + transient display state. Display fields
  // (`ghostBarsRemaining`, `ghostTargetBars`) are written by the
  // ghost module each bar; not part of saved state.
  sceneGraph: SceneGraphConfig;
  ghostBarsRemaining: number;
  ghostTargetBars: number;
  // Composition-level step reference for shape phase. Unlike sceneStartStep
  // (which resets on every bank swap), this persists across swaps so the
  // arc/build/decay phase counts up over the full phaseLength. Reset to
  // current globalStep when transport restarts or ghost is re-enabled.
  ghostCompositionStartStep: number;
  // Pick-rationale ring buffer (newest last). GhostDebug renders the tail
  // as a datafeed. Cleared on resetGhost.
  ghostPickLog: GhostPickLogEntry[];
  setSceneGraphEnabled: (enabled: boolean) => void;
  setSceneGraphMinBars: (bars: number) => void;
  setSceneGraphMaxBars: (bars: number) => void;
  setSceneGraphTransitionBars: (bars: number) => void;
  setSceneGraphShape: (shape: SceneShape) => void;
  setSceneGraphPhaseLength: (bars: number) => void;
  setSceneGraphBankOrderMode: (mode: BankOrderMode) => void;
  setGhostDisplay: (remaining: number, target: number) => void;
  setGhostCompositionStart: (step: number) => void;
  pushGhostPickEvent: (entry: GhostPickLogEntry) => void;
  setDwellOnLastBankChange: (slot: number, dwellBars: number) => void;
  clearGhostPickLog: () => void;
  toasts: Toast[];
  pushToast: (t: Omit<Toast, 'id' | 'createdAt'>) => void;
  dismissToast: (id: string) => void;
  setMacros: (m: Partial<BankMacros>) => void;
}

export const MAX_STEPS = 64;
export const DEFAULT_LENGTH = 16;

function emptySteps(): Step[] {
  return Array.from({ length: MAX_STEPS }, () => ({
    on: false,
    velocity: 1,
    pitch: 0,
    probability: 100,
    ratchet: 1,
    microTiming: 0,
    gate: 1,
    tieToNext: false,
  }));
}

// Apply a partial update to active tracks AND every saved bank's tracks
// for the matching trackId. Used by GLOBAL per-track knobs (gain / fxSend
// / pan / filterCutoff / filterResonance / octave) so user-adjusted mix
// settings persist across bank swaps. Pattern fields (steps / length /
// mutation / etc) deliberately do NOT use this — those stay per-bank so
// each pattern can have its own rhythmic state.
function propagateTrackUpdate(
  state: SequencerState,
  trackId: string,
  updates: Partial<Track>,
): { tracks: Track[]; banks: (BankSlot | null)[] } {
  return {
    tracks: state.tracks.map((t) =>
      t.id === trackId ? { ...t, ...updates } : t
    ),
    banks: state.banks.map((bank) => {
      if (!bank) return bank;
      if (!bank.tracks.some((t) => t.id === trackId)) return bank;
      return {
        ...bank,
        tracks: bank.tracks.map((t) =>
          t.id === trackId ? { ...t, ...updates } : t
        ),
      };
    }),
  };
}

// Voice-update logic shared between active-track and bank-snapshot updates
// inside setTrackSource. Each per-bank track gets evaluated independently —
// addingMelodic / sameInstrument / sameVoice checks compare against THAT
// bank's prior source, so banks already on the new voice keep their custom
// edits (sameVoice short-circuits the trackDefaults wipe) while banks on a
// different voice receive the fresh defaults.
function updateTrackVoice(t: Track, source: TrackSource): Track {
  const sameInstrument =
    source.kind === 'instrument' &&
    t.source.kind === 'instrument' &&
    t.source.id === source.id;
  const midi =
    source.kind === 'instrument' && !sameInstrument
      ? snapshotInstrumentMidi(source.id)
      : t.midi;
  // Empty → melodic transition resets pitchInterp to 'semitones' (UI
  // label: "ignore"). Without this, a previously-empty row inherits
  // whatever follower mode the preset slot was last in (often
  // chord-tone), which makes "add a new melodic channel" surprising.
  const addingMelodic = t.source.kind === 'empty' && sourceIsMelodic(source);
  const pitchInterp = addingMelodic ? 'semitones' : t.pitchInterp;
  // Voice-specific track-mix defaults (cutoff / fxSend / gain / etc).
  // Applied only when switching TO a different voice — same-voice
  // re-selection preserves user edits. Mirrors the sameInstrument
  // midi-reset logic above.
  const sameVoice =
    source.kind === 'voice' &&
    t.source.kind === 'voice' &&
    t.source.id === source.id;
  const voiceDefs =
    source.kind === 'voice' && !sameVoice
      ? voiceTrackDefaults(source.id)
      : undefined;
  return { ...t, source, midi, pitchInterp, ...(voiceDefs ?? {}) };
}

export function cloneTrack(t: Track): Track {
  return {
    ...t,
    source: { ...t.source } as TrackSource,
    midi: { ...t.midi },
    euclidean: { ...t.euclidean },
    defaultChordVoicing: { ...t.defaultChordVoicing },
    steps: t.steps.map((s) => ({
      ...s,
      chordVoicing: s.chordVoicing ? { ...s.chordVoicing } : undefined,
    })),
    // Runtime UI state — never round-tripped through bank snapshots.
    inputArmed: false,
  };
}

// The MIDI record arm (`inputArmed`) is GLOBAL rig state, not per-pattern: a
// performer arms a track once and expects it to stay armed across bank/scene/
// song swaps. But every swap rebuilds `tracks` via cloneTrack (which clears the
// flag so it never bakes into snapshots/saves), so the arm would be lost on each
// pattern change. This carries the arm forward onto the swap target, matched by
// stable trackId. No-op when nothing is armed, or when the armed track has no
// counterpart in the incoming set.
function withInputArm(prevTracks: Track[], newTracks: Track[]): Track[] {
  const armedIds = new Set(prevTracks.filter((t) => t.inputArmed).map((t) => t.id));
  if (armedIds.size === 0) return newTracks;
  return newTracks.map((t) => (armedIds.has(t.id) ? { ...t, inputArmed: true } : t));
}

// On a fresh load (.seq / .seqcomp / .seqset) we reset every scene to its
// first bank (bank 1) and the live state lands on scene 1 / bank 1 — a loaded
// piece always starts from the top, not wherever it happened to be saved. This
// resets a single scene's snapshot: active bank → 0 and its live tracks →
// bank 0's content (so navigating to it later lands on bank 1, coherently).
export function resetSceneToFirstBank(scene: Scene | null): Scene | null {
  if (!scene) return scene;
  const bank0 = scene.banks[0];
  if (!bank0) return scene; // empty first slot — leave the scene untouched
  return { ...scene, activeBank: 0, tracks: bank0.tracks.map(cloneTrack) };
}

// Reset a whole song to its top: every scene → bank 1, and the song's own live
// state (the scene it loads with) → scene 1 / bank 1. Used on .seqset load so
// EVERY song in the set starts from the top, not just the active one — when
// you later switch to song N it lands on its scene 1 / bank 1.
export function resetSongToFirstSceneBank(song: Song | null): Song | null {
  if (!song) return song;
  const scenes = song.scenes.map(resetSceneToFirstBank);
  const scene0 = scenes[0];
  if (scene0) {
    return {
      ...song,
      scenes,
      activeScene: 0,
      activeBank: 0,
      tracks: scene0.tracks.map(cloneTrack), // scene 1 / bank 1 content
      banks: scene0.banks,
    };
  }
  // No scenes — at least reset the song's own active bank to bank 1.
  const bank0 = song.banks[0];
  if (bank0) return { ...song, scenes, activeBank: 0, tracks: bank0.tracks.map(cloneTrack) };
  return { ...song, scenes };
}

// Pad-slot indices 14 and 15 are the last two on the 1×16 pad row. Newly
// snapped banks at those slots default to 'transition' kind so the user's
// "transition pattern" convention requires no extra UI gesture.
export const TRANSITION_SLOT_START = 14;

// EDIT / PERFORM. EDIT: every hand edit is folded back into its bank and scene
// before anything swaps them out, whoever asked for the swap (a click or song
// mode), and Ghost is off. PERFORM: nothing sticks. `written` holds the song as
// it stood on entering, banks and scenes come back from their stored slots,
// saves write `written`, and leaving restores it. Shift-click still prints.
export type WorkMode = 'edit' | 'perform';
const WRITTEN_FX_KEYS = [
  'tape', 'glitch', 'reverb', 'delay', 'saturation', 'master', 'channelStrips',
] as const;
const WRITTEN_SONG_KEYS = [
  'songTitle', 'bpm', 'rootNote', 'scale', 'tracks', 'lfos', 'density', 'chaos',
  'motion', 'drift', 'tension', 'voicing', 'banks', 'activeBank', 'sceneGraph',
  'composition', 'arrangement',
] as const;
export type WrittenSong = Pick<
  SequencerState,
  (typeof WRITTEN_FX_KEYS)[number] | (typeof WRITTEN_SONG_KEYS)[number]
>;

function pickKeys<K extends keyof SequencerState>(s: SequencerState, keys: readonly K[]): Pick<SequencerState, K> {
  const out = {} as Pick<SequencerState, K>;
  for (const k of keys) out[k] = s[k];
  return out;
}

function captureWritten(s: SequencerState): WrittenSong {
  const banks = banksWithLiveActiveBank(s);
  const scenes = composeLiveActiveScene(s);
  return {
    ...pickKeys(s, WRITTEN_FX_KEYS),
    ...pickKeys(s, WRITTEN_SONG_KEYS),
    banks,
    composition: { ...s.composition, scenes, pendingScene: null },
    sceneGraph: { ...s.sceneGraph, enabled: false },
  };
}

// What a save should write: the live state in EDIT, the song as written in PERFORM.
export function writtenState(s: SequencerState): SequencerState {
  return s.written ? { ...s, ...s.written } : s;
}

// A new song arrived while performing: it is the written song from here on. If it
// carries no FX, they stay as they were written, not as they're being ridden.
function recaptureWritten(s: SequencerState, keepFx: boolean): Partial<SequencerState> {
  if (!s.written) return {};
  const next = captureWritten(s);
  return { written: keepFx ? { ...next, ...pickKeys(s.written as SequencerState, WRITTEN_FX_KEYS) } : next };
}

// After a file is opened: Ghost follows the mode, not the file, and while
// performing the file becomes the written song.
export function adoptOpenedSong(before: SequencerState): void {
  useSequencerStore.setState((s) => {
    if (s.workMode === 'edit') return { sceneGraph: { ...s.sceneGraph, enabled: false } };
    if (!before.written) return {};
    return {
      written: captureWritten(s),
      sceneGraph: { ...s.sceneGraph, enabled: before.sceneGraph.enabled },
    };
  });
}

// Fields that aren't the pattern: view state, the runtime mutation control, and
// the band-wide knobs (their setters already write every bank; a swap carries
// the live value over whatever the slot holds).
const NOT_PATTERN = new Set<keyof Track>([
  'viewPage', 'lastPitch', 'inputArmed', 'mutation', 'mute', 'solo', 'gain',
  'fxSend', 'pan', 'filterCutoff', 'filterResonance', 'octave', 'output',
]);
function patternDiffers(live: Track[], stored: Track[], mutesToo: boolean): boolean {
  if (live.length !== stored.length) return true;
  const byId = new Map(stored.map((t) => [t.id, t]));
  return live.some((t) => {
    const o = byId.get(t.id);
    if (!o) return true;
    if (mutesToo && (t.mute !== o.mute || t.solo !== o.solo)) return true;
    const keys = new Set([...Object.keys(t), ...Object.keys(o)] as (keyof Track)[]);
    for (const k of keys) {
      if (NOT_PATTERN.has(k) || t[k] === o[k]) continue;
      if (JSON.stringify(t[k]) !== JSON.stringify(o[k])) return true;
    }
    return false;
  });
}

function snapshotBank(
  state: {
    tracks: Track[];
    density: number;
    chaos: number;
    motion: number;
    drift: number;
    tension: number;
    voicing: number;
  },
  slotIndex: number
): BankSlot {
  const slot: BankSlot = {
    tracks: state.tracks.map(cloneTrack),
    macros: {
      density: state.density,
      chaos: state.chaos,
      motion: state.motion,
      drift: state.drift,
      tension: state.tension,
      voicing: state.voicing,
    },
    kind: slotIndex >= TRANSITION_SLOT_START ? 'transition' : 'scene',
  };
  slot.entropy = bankEntropyTotal(slot);
  return slot;
}

// Returns the banks array with the ACTIVE bank slot folded from the live
// working pattern (s.tracks + macros). The active bank is edited via the
// live state; its stored slot goes stale the moment a step changes. Used
// by capture/serialize paths so the active bank reflects current edits
// (auto-save). Per-bank metadata (dwellBars / recipe) is carried over —
// it isn't part of the live pattern. No-op when no active bank.
// In song mode the mutes on screen belong to the arrangement row, so the slot
// keeps its own. A slot whose pattern already matches is returned untouched, so
// playing a song through never rewrites it. An empty active slot (a new project
// that was never printed) is filled as soon as it holds a step.
export function banksWithLiveActiveBank(
  state: SequencerState
): (BankSlot | null)[] {
  const { activeBank } = state;
  if (activeBank === null) return state.banks;
  const prev = state.banks[activeBank];
  if (!prev) {
    if (!state.tracks.some((t) => t.steps.some((st) => st.on))) return state.banks;
    const banks = state.banks.slice();
    banks[activeBank] = snapshotBank(state, activeBank);
    return banks;
  }
  const inSong = state.arrangement.active && state.arrangement.rows.length > 0;
  if (!patternDiffers(state.tracks, prev.tracks, !inSong)) return state.banks;
  const fresh = snapshotBank(state, activeBank);
  if (inSong) {
    const stored = new Map(prev.tracks.map((t) => [t.id, t]));
    fresh.tracks = fresh.tracks.map((t) => {
      const o = stored.get(t.id);
      return o ? { ...t, mute: o.mute, solo: o.solo } : t;
    });
    fresh.entropy = bankEntropyTotal(fresh);
  }
  if (prev.dwellBars !== undefined) fresh.dwellBars = prev.dwellBars;
  if (prev.recipe !== undefined) fresh.recipe = prev.recipe;
  const banks = state.banks.slice();
  banks[activeBank] = fresh;
  return banks;
}

const rawPresetTracks = defaultPreset.tracks as Array<Partial<Track> & { id: string }>;
const presetTracks = applyPositionalRoleDefaults(
  ensureBothSections(rawPresetTracks.map(hydrateTrack)),
  rawPresetTracks
);
// Seed the chord context against the preset's scene root + scale so the very
// first follower-row trigger (before the chord master has played a step)
// harmonizes against the preset's intended key rather than the chord-context
// module's hardcoded C-major fallback.
resetChordContext(defaultPreset.rootNote, defaultPreset.scale as Scale);

function clamp01(v: unknown, fallback = 0.5): number {
  return typeof v === 'number' && Number.isFinite(v)
    ? Math.max(0, Math.min(1, v))
    : fallback;
}

const initialMacros: BankMacros = {
  density: clamp01((defaultPreset as { density?: unknown }).density),
  chaos: clamp01((defaultPreset as { chaos?: unknown }).chaos),
  motion: clamp01((defaultPreset as { motion?: unknown }).motion, 0.5),
  drift: clamp01((defaultPreset as { drift?: unknown }).drift, 1),
  tension: clamp01((defaultPreset as { tension?: unknown }).tension),
  voicing: clamp01((defaultPreset as { voicing?: unknown }).voicing),
};

// Hydrate banks from the preset when provided. Fallback seeder runs when
// the preset has no `banks` field — preserves the legacy single-slot init.
const initialBanks: (BankSlot | null)[] = hydrateBanks(
  (defaultPreset as { banks?: unknown }).banks,
  () => ({
    tracks: presetTracks.map(cloneTrack),
    macros: { ...initialMacros },
  })
);

// Startup-sequence prefill for the GhostDebug event log. Rendered with the
// same hex-chunk styling as manual entries so the log surface isn't empty
// on first launch. Pure flavor — datafeed framing.
function bootNonce(): string {
  let s = '';
  while (s.length < 12) s += Math.random().toString(16).slice(2);
  return s.slice(0, 12).toUpperCase();
}
const STARTUP_LOG: GhostPickLogEntry[] = [
  { kind: 'system', globalStep: 0, label: 'boot', nonce: bootNonce() },
  { kind: 'system', globalStep: 0, label: 'palette', nonce: bootNonce() },
  { kind: 'system', globalStep: 0, label: 'entropy', nonce: bootNonce() },
  { kind: 'system', globalStep: 0, label: 'ghost idle', nonce: bootNonce() },
  { kind: 'system', globalStep: 0, label: 'ready', nonce: bootNonce() },
];

// Validate activeBank: must be a populated slot, else fall back to the first
// populated slot (or 0 if none).
const rawActiveBank = (defaultPreset as { activeBank?: unknown }).activeBank;
const requestedActive =
  typeof rawActiveBank === 'number' && Number.isFinite(rawActiveBank)
    ? Math.max(0, Math.min(BANK_SLOT_COUNT - 1, Math.floor(rawActiveBank)))
    : 0;
const initialActiveBank = initialBanks[requestedActive]
  ? requestedActive
  : initialBanks.findIndex((b) => b !== null) >= 0
    ? initialBanks.findIndex((b) => b !== null)
    : 0;

function fireTrackProgramChange(track: Track, fallbackId: string | null): void {
  if (track.source.kind !== 'instrument') return;
  const { channel, portName, program, bankMSB, bankLSB } = track.midi;
  if (program === null && bankMSB === null && bankLSB === null) return;
  const deviceId = resolveDeviceId(portName, fallbackId);
  if (!deviceId) return;
  sendPatchSelect(deviceId, channel, bankMSB, bankLSB, program);
}

export const useSequencerStore = create<SequencerState>((set) => ({
  bpm: defaultPreset.bpm,
  rootNote: defaultPreset.rootNote,
  scale: defaultPreset.scale as Scale,
  tracks: presetTracks,
  lfos: hydrateLFOs((defaultPreset as unknown as { lfos?: LFO[] }).lfos),
  selectingLFO: null,
  globalStep: 0,
  sceneStartStep: 0,
  arrangement: DEFAULT_ARRANGEMENT,
  pendingArrangementBank: null,
  arrangementRange: null,
  playing: false,
  editMode: 'live',
  screenMode: 'roll',
  focusedTrackId: null,
  midiOutDeviceId: null,
  midiClockOutPorts: readPersistedClockOut(),
  syncSource: readPersistedSyncSource(),
  clockFollowTransport: readPersistedClockFollowTransport(),
  midiClockInPort: readPersistedClockIn(),
  midiThruIn: readPersistedString(LS_MIDI_THRU_IN),
  midiThruOut: readPersistedString(LS_MIDI_THRU_OUT),
  clockFollowLocked: false,
  clockFollowLaunchPending: false,
  externalMixerProfileId: readPersistedExternalMixerProfile(),
  externalMixerPort: readPersistedExternalMixerPort(),
  liveMasterOff: readPersistedLiveMasterOff(),
  midiRecInputPort: readPersistedString(LS_MIDI_REC_INPUT),
  midiRecByChannel: readPersistedString(LS_MIDI_REC_BY_CHANNEL) === '1',
  songTitle: null,
  songSwaps: 0,
  docPath: null,
  docDirty: false,
  instrumentGate: null,
  workMode: 'edit',
  written: null,
  setWorkMode: (mode) => {
    const s = useSequencerStore.getState();
    if (mode === s.workMode) return;
    if (mode === 'perform') {
      const written = captureWritten(s);
      set({
        workMode: 'perform',
        written,
        banks: written.banks,
        composition: { ...written.composition, pendingScene: s.composition.pendingScene },
      });
      return;
    }
    const w = s.written;
    if (!w) {
      set({ workMode: 'edit', sceneGraph: { ...s.sceneGraph, enabled: false } });
      return;
    }
    restoreWritten(set, s, w);
  },
  viewSection: 'drum',
  density: initialMacros.density,
  chaos: initialMacros.chaos,
  motion: initialMacros.motion,
  drift: initialMacros.drift,
  tension: initialMacros.tension,
  voicing: initialMacros.voicing,
  banks: initialBanks,
  activeBank: initialActiveBank,
  pendingBank: null,
  freeze: false,
  armed: false,
  setArmed: (v) => set({ armed: v }),
  toggleArmed: () => set((s) => ({ armed: !s.armed })),
  clickIn: false,
  setClickIn: (v) => set({ clickIn: v }),
  toggleClickIn: () => set((s) => ({ clickIn: !s.clickIn })),
  bootDone: false,
  setBootDone: (v) => set({ bootDone: v }),
  metronome: false,
  setMetronome: (v) => set({ metronome: v }),
  toggleMetronome: () => set((s) => ({ metronome: !s.metronome })),
  multitrack: false,
  setMultitrack: (v) => set({ multitrack: v }),
  toggleMultitrack: () => set((s) => ({ multitrack: !s.multitrack })),
  sceneGraph: hydrateSceneGraph((defaultPreset as { sceneGraph?: unknown }).sceneGraph),
  ghostBarsRemaining: 0,
  ghostTargetBars: 0,
  ghostCompositionStartStep: 0,
  ghostPickLog: [...STARTUP_LOG],
  toasts: [],
  composition: {
    scenes: Array.from({ length: COMPOSITION_SLOT_COUNT }, () => null),
    activeScene: null,
    pendingScene: null,
    endsAfterLast: true,
  },
  performance: {
    ...DEFAULT_PERFORMANCE,
    songs: [...DEFAULT_PERFORMANCE.songs],
    songPaths: [...DEFAULT_PERFORMANCE.songPaths],
  },
  // FX param setters are pure state writes. The canonical store→engine
  // bridge is the App.tsx RAF loop, which reads these slices each frame
  // and pushes changed values to the Rust engine (LFO modulation of audio
  // params is computed engine-side).
  tape: hydrateTapeFromPreset((defaultPreset as { tape?: unknown }).tape),
  setTape: (patch) =>
    set((state) => ({ tape: { ...state.tape, ...patch } })),
  glitch: hydrateGlitchFromPreset((defaultPreset as { glitch?: unknown }).glitch),
  setGlitch: (patch) =>
    set((state) => ({ glitch: { ...state.glitch, ...patch } })),
  reverb: hydrateReverbFromPreset((defaultPreset as { reverb?: unknown }).reverb),
  setReverb: (patch) =>
    set((state) => ({ reverb: { ...state.reverb, ...patch } })),
  delay: { ...DEFAULT_DELAY_PARAMS },
  setDelay: (patch) =>
    set((state) => ({ delay: { ...state.delay, ...patch } })),
  nativeMix: readPersistedNativeMix(),
  setNativeMix: (patch) =>
    set((state) => {
      const merged: NativeMix = { ...state.nativeMix, ...patch };
      // Merge nested outputs deeply since partial patches may carry just one
      // of their fields. The bool/scalar fields are flat-merged above.
      if (patch.fxOutput) {
        merged.fxOutput = { ...state.nativeMix.fxOutput, ...patch.fxOutput };
      }
      if (patch.metronomeOutput) {
        merged.metronomeOutput = { ...state.nativeMix.metronomeOutput, ...patch.metronomeOutput };
      }
      writePersistedNativeMix(merged);
      return { nativeMix: merged };
    }),
  saturation: hydrateSaturationFromPreset((defaultPreset as { saturation?: unknown }).saturation),
  setSaturation: (patch) =>
    set((state) => ({ saturation: { ...state.saturation, ...patch } })),
  master: hydrateMasterFromPreset((defaultPreset as { master?: unknown }).master),
  setMaster: (patch) =>
    set((state) => ({ master: { ...state.master, ...patch } })),
  setMasterPreset: (name) =>
    set(() => {
      const preset = MASTER_PRESETS[name];
      if (!preset) return {};
      return { master: { ...preset } };
    }),
  channelStrips: {},
  setEqBand: (trackId, band, patch) =>
    set((state) => {
      const cur = state.channelStrips[trackId] ?? defaultChannelStrip();
      const bands = cur.eq.bands.map((b, i) => (i === band ? { ...b, ...patch } : b));
      return {
        channelStrips: { ...state.channelStrips, [trackId]: { ...cur, eq: { bands } } },
      };
    }),
  setStripBypass: (trackId, bypass) =>
    set((state) => {
      const cur = state.channelStrips[trackId] ?? defaultChannelStrip();
      return { channelStrips: { ...state.channelStrips, [trackId]: { ...cur, bypass } } };
    }),
  setFat: (trackId, patch) =>
    set((state) => {
      const cur = state.channelStrips[trackId] ?? defaultChannelStrip();
      return {
        channelStrips: { ...state.channelStrips, [trackId]: { ...cur, fat: { ...cur.fat, ...patch } } },
      };
    }),
  setComp: (trackId, patch) =>
    set((state) => {
      const cur = state.channelStrips[trackId] ?? defaultChannelStrip();
      return {
        channelStrips: { ...state.channelStrips, [trackId]: { ...cur, comp: { ...cur.comp, ...patch } } },
      };
    }),
  setChannelStrips: (channelStrips) => set({ channelStrips }),
  setDensity: (v) => {
    // Notify ghost that the user touched density so its per-frame smoother
    // backs off for ~2 bars (lets the user hold the knob at a value without
    // ghost immediately yanking it back). markManualOverride does the same for
    // any LFO routed to density — the hand wins.
    noteDensityUserInput();
    markManualOverride(GLOBAL_TRACK_ID, 'density');
    set({ density: clamp01(v) });
  },
  setChaos: (v) => {
    markManualOverride(GLOBAL_TRACK_ID, 'chaos');
    set({ chaos: clamp01(v) });
  },
  setMotion: (v) => {
    markManualOverride(GLOBAL_TRACK_ID, 'motion');
    set({ motion: clamp01(v) });
  },
  setDrift: (v) => {
    markManualOverride(GLOBAL_TRACK_ID, 'drift');
    set({ drift: clamp01(v) });
  },
  setTension: (v) => {
    markManualOverride(GLOBAL_TRACK_ID, 'tension');
    set({ tension: clamp01(v) });
  },
  setVoicing: (v) => {
    markManualOverride(GLOBAL_TRACK_ID, 'voicing');
    set({ voicing: clamp01(v) });
  },
  setFreeze: (v) => {
    if (v) freezeLFOs(useSequencerStore.getState().lfos);
    else unfreezeLFOs();
    set({ freeze: v });
  },
  toggleFreeze: () => {
    const next = !useSequencerStore.getState().freeze;
    if (next) freezeLFOs(useSequencerStore.getState().lfos);
    else unfreezeLFOs();
    set({ freeze: next });
  },
  setViewSection: (viewSection) => set({ viewSection }),
  setMidiOutDeviceId: (midiOutDeviceId) => set({ midiOutDeviceId }),
  setMidiClockOutPorts: (midiClockOutPorts) => {
    writePersistedClockOut(midiClockOutPorts);
    set({ midiClockOutPorts });
  },
  setSyncSource: (syncSource) => {
    writePersistedSyncSource(syncSource);
    set({ syncSource });
  },
  setClockFollowTransport: (clockFollowTransport) => {
    writePersistedClockFollowTransport(clockFollowTransport);
    set({ clockFollowTransport });
  },
  setMidiClockInPort: (midiClockInPort) => {
    writePersistedClockIn(midiClockInPort);
    set({ midiClockInPort });
  },
  setMidiThruIn: (midiThruIn) => {
    writePersistedString(LS_MIDI_THRU_IN, midiThruIn);
    set({ midiThruIn });
  },
  setMidiThruOut: (midiThruOut) => {
    writePersistedString(LS_MIDI_THRU_OUT, midiThruOut);
    set({ midiThruOut });
  },
  setClockFollowLocked: (clockFollowLocked) => set({ clockFollowLocked }),
  setClockFollowLaunchPending: (clockFollowLaunchPending) => set({ clockFollowLaunchPending }),
  setExternalMixerProfileId: (externalMixerProfileId) => {
    writePersistedExternalMixerProfile(externalMixerProfileId);
    set({ externalMixerProfileId });
  },
  setLiveMasterOff: (liveMasterOff) => {
    writePersistedLiveMasterOff(liveMasterOff);
    set({ liveMasterOff });
  },
  setExternalMixerPort: (externalMixerPort) => {
    writePersistedExternalMixerPort(externalMixerPort);
    set({ externalMixerPort });
  },
  setTrackSource: (trackId, source) => {
    // Voice changes propagate band-wide: active tracks AND every saved bank
    // get the same voice update applied to the matching trackId. Voice =
    // band identity (source + midi + pitchInterp + voice trackDefaults).
    // Pattern state (steps / length / mutation / etc.) stays per-bank since
    // that's "what the band is playing right now," not "who the band is."
    let nextTrack: Track | null = null;
    set((state) => {
      const newTracks = state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        nextTrack = updateTrackVoice(t, source);
        return nextTrack;
      });
      const newBanks = state.banks.map((bank) => {
        if (!bank) return bank;
        const bankHasTrack = bank.tracks.some((t) => t.id === trackId);
        if (!bankHasTrack) return bank;
        return {
          ...bank,
          tracks: bank.tracks.map((t) =>
            t.id === trackId ? updateTrackVoice(t, source) : t
          ),
        };
      });
      return { tracks: newTracks, banks: newBanks };
    });
    if (nextTrack) {
      const { midiOutDeviceId } = useSequencerStore.getState();
      fireTrackProgramChange(nextTrack, midiOutDeviceId);
    }
  },
  applyPreset: (presetId) => {
    const preset = PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    const firedTracks: Track[] = [];
    set((state) => {
      const visible = state.tracks.filter((t) => t.section === state.viewSection);
      return {
        tracks: state.tracks.map((t) => {
          const idx = visible.findIndex((v) => v.id === t.id);
          if (idx < 0) return t;
          const slot = preset.slots[idx];
          if (!slot || slot.kind === 'empty') return t;
          const next: TrackSource =
            slot.kind === 'voice'
              ? { kind: 'voice', id: slot.id }
              : { kind: 'instrument', id: slot.id };
          // snapshot midi when assigning a different instrument; same-id
          // reapply preserves user edits.
          const sameInstrument =
            next.kind === 'instrument' &&
            t.source.kind === 'instrument' &&
            t.source.id === next.id;
          const midi =
            next.kind === 'instrument' && !sameInstrument
              ? snapshotInstrumentMidi(next.id)
              : t.midi;
          const merged: Track = { ...t, source: next, midi };
          if (next.kind === 'instrument') firedTracks.push(merged);
          return merged;
        }),
      };
    });
    const { midiOutDeviceId } = useSequencerStore.getState();
    for (const t of firedTracks) fireTrackProgramChange(t, midiOutDeviceId);
  },
  initProject: () => {
    set((state) => ({
      workMode: 'edit',
      written: null,
      songTitle: null,
      docPath: null,
      docDirty: false,
      tracks: state.tracks.map(blankTrack),
      channelStrips: {},
      lfos: defaultLFOs(),
      density: 0.5,
      chaos: 0.5,
      motion: 0.5,
      drift: 1,
      tension: 0.5,
      voicing: 0,
      banks: Array.from({ length: BANK_SLOT_COUNT }, () => null),
      activeBank: 0,
      pendingBank: null,
      sceneStartStep: 0,
      sceneGraph: { ...DEFAULT_SCENE_GRAPH },
      ghostBarsRemaining: 0,
      ghostTargetBars: 0,
      ghostCompositionStartStep: 0,
      ghostPickLog: [...STARTUP_LOG],
      toasts: [],
      composition: {
        scenes: Array.from({ length: COMPOSITION_SLOT_COUNT }, () => null),
        activeScene: null,
        pendingScene: null,
        endsAfterLast: true,
      },
      performance: {
        ...state.performance,
        setPath: null,
        songs: Array.from({ length: PERFORMANCE_SLOT_COUNT }, () => null),
        songPaths: Array.from({ length: PERFORMANCE_SLOT_COUNT }, () => null),
        activeSong: null,
        pendingSong: null,
        tailOutBarsRemaining: 0,
      },
    }));
  },
  fireAllProgramChanges: () => sendSongPatches(useSequencerStore.getState(), true),
  setTrackMidi: (trackId, patch) => {
    let nextTrack: Track | null = null;
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        nextTrack = { ...t, midi: { ...t.midi, ...patch } };
        return nextTrack;
      }),
    }));
    if (nextTrack) {
      const { midiOutDeviceId } = useSequencerStore.getState();
      fireTrackProgramChange(nextTrack, midiOutDeviceId);
    }
  },
  fireTrackProgram: (trackId) => {
    const state = useSequencerStore.getState();
    const track = state.tracks.find((t) => t.id === trackId);
    if (track) fireTrackProgramChange(track, state.midiOutDeviceId);
  },
  setEditMode: (editMode) => set({ editMode }),
  setScreenMode: (screenMode) => set({ screenMode }),
  selectedStep: null,
  // Selecting a step (click-driven now, not hover) focuses its channel, so the
  // ROLL screen + StepInspector stay locked to the same channel.
  setSelectedStep: (selectedStep) =>
    set(
      selectedStep
        ? { selectedStep, focusedTrackId: selectedStep.trackId }
        : { selectedStep },
    ),
  tieAnchor: null,
  setTieAnchor: (tieAnchor) =>
    set(tieAnchor ? { tieAnchor, focusedTrackId: tieAnchor.trackId } : { tieAnchor }),
  // Hover does NOT touch focusedTrackId — purely the write target.
  hoveredStep: null,
  setHoveredStep: (hoveredStep) => set({ hoveredStep }),
  setFocusedTrackId: (focusedTrackId) => set({ focusedTrackId }),
  setLFODepth: (id, depth) => {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(depth) ? depth : 0));
    set((state) => ({
      lfos: state.lfos.map((l) => (l.id === id ? { ...l, depth: clamped } : l)),
    }));
  },
  setLFOShape: (id, shape) =>
    set((state) => ({
      lfos: state.lfos.map((l) => (l.id === id ? { ...l, shape } : l)),
    })),
  toggleLFODestination: (id, destination) => {
    // Capture add-vs-remove before the set so the stream label can show
    // which way the toggle went without diffing destinations arrays.
    const lfoBefore = useSequencerStore.getState().lfos.find((l) => l.id === id);
    const existed =
      lfoBefore?.destinations.some(
        (d) => d.trackId === destination.trackId && d.knob === destination.knob
      ) ?? false;
    set((state) => ({
      lfos: state.lfos.map((l) => {
        if (l.id !== id) return l;
        const exists = l.destinations.some(
          (d) => d.trackId === destination.trackId && d.knob === destination.knob
        );
        return {
          ...l,
          destinations: exists
            ? l.destinations.filter(
                (d) => !(d.trackId === destination.trackId && d.knob === destination.knob)
              )
            : [...l.destinations, destination],
        };
      }),
    }));
    const trackLabel = destination.trackId ? ` ${destination.trackId}` : '';
    emitStreamEvent({
      kind: 'param',
      label: `LFO${id} ${existed ? '✕' : '→'} ${destination.knob}${trackLabel}`,
    });
  },
  clearLFODestinations: (id) => {
    set((state) => ({
      lfos: state.lfos.map((l) => (l.id === id ? { ...l, destinations: [] } : l)),
    }));
    emitStreamEvent({ kind: 'param', label: `LFO${id} · clear` });
  },
  setSelectingLFO: (id) => set({ selectingLFO: id }),
  setBpm: (bpm) => {
    const clamped = Math.max(40, Math.min(240, Number.isFinite(bpm) ? bpm : 120));
    set({ bpm: clamped });
  },
  setRootNote: (rootNote) => set({ rootNote }),
  setScale: (scale) => set({ scale }),
  toggleStep: (trackId, index) =>
    set((state) => {
      let turningOn = false;
      let velocity = 1;
      let trackIdx = -1;
      const tracks = state.tracks.map((t, ti) => {
        if (t.id !== trackId) return t;
        trackIdx = ti;
        const steps = t.steps.slice();
        const wasOn = steps[index].on;
        turningOn = !wasOn;
        if (turningOn) {
          steps[index] = { ...steps[index], on: true, pitch: t.lastPitch };
          velocity = steps[index].velocity;
        } else {
          // walk forward from this step clearing tieToNext until the chain
          // breaks, so removing the step also tears down its outgoing tie chain
          let cur = index;
          while (cur < t.length && steps[cur].tieToNext) {
            steps[cur] = { ...steps[cur], tieToNext: false };
            cur++;
          }
          steps[index] = { ...steps[index], on: false };
        }
        return { ...t, steps };
      });
      // Push a step-placement entry to the event log when turning ON.
      // Off-toggles are removals, not placements — skip.
      let log = state.ghostPickLog;
      if (turningOn && trackIdx >= 0) {
        const entry: GhostPickLogEntry = {
          kind: 'step',
          globalStep: state.globalStep,
          track: trackIdx,
          step: index,
          value: velocity,
        };
        log = state.ghostPickLog.concat(entry);
        if (log.length > GHOST_PICK_LOG_LIMIT) {
          log = log.slice(log.length - GHOST_PICK_LOG_LIMIT);
        }
      }
      return { tracks, ghostPickLog: log };
    }),
  setStepPitch: (trackId, index, pitch) =>
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const steps = t.steps.slice();
        steps[index] = { ...steps[index], pitch };
        return { ...t, steps, lastPitch: pitch };
      }),
    })),
  // Slice-mode random flag (break voices). Sparse: false collapses to undefined
  // so it doesn't bloat the .seq for the common (fixed-slice) case.
  setStepSliceRandom: (trackId, index, on) =>
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const steps = t.steps.slice();
        steps[index] = { ...steps[index], sliceRandom: on || undefined };
        return { ...t, steps };
      }),
    })),
  setStepVelocity: (trackId, index, velocity) =>
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const steps = t.steps.slice();
        steps[index] = { ...steps[index], velocity };
        return { ...t, steps };
      }),
    })),
  setStepOn: (trackId, index, on) =>
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const steps = t.steps.slice();
        steps[index] = { ...steps[index], on };
        return { ...t, steps };
      }),
    })),
  setStepProbability: (trackId, index, probability) =>
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const steps = t.steps.slice();
        steps[index] = { ...steps[index], probability };
        return { ...t, steps };
      }),
    })),
  setStepRatchet: (trackId, index, ratchet) =>
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const steps = t.steps.slice();
        steps[index] = { ...steps[index], ratchet };
        return { ...t, steps };
      }),
    })),
  setStepMicroTiming: (trackId, index, microTiming) =>
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const steps = t.steps.slice();
        steps[index] = { ...steps[index], microTiming };
        return { ...t, steps };
      }),
    })),
  setStepGate: (trackId, index, gate) =>
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const steps = t.steps.slice();
        steps[index] = { ...steps[index], gate };
        return { ...t, steps };
      }),
    })),
  setStepTie: (trackId, index, tied) =>
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const steps = t.steps.slice();
        steps[index] = { ...steps[index], tieToNext: tied };
        return { ...t, steps };
      }),
    })),
  setStepChordVoicing: (trackId, index, voicing) =>
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const steps = t.steps.slice();
        const cur = steps[index];
        // undefined → strip the plock; otherwise overwrite the existing voicing.
        const { chordVoicing: _omit, ...rest } = cur;
        steps[index] = voicing === undefined ? rest : { ...rest, chordVoicing: voicing };
        return { ...t, steps };
      }),
    })),
  setStepAccumulator: (trackId, index, cfg) =>
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const steps = t.steps.slice();
        const cur = steps[index];
        // undefined → strip the plock; otherwise overwrite.
        const { accumulator: _omit, ...rest } = cur;
        steps[index] = cfg === undefined ? rest : { ...rest, accumulator: cfg };
        return { ...t, steps };
      }),
    })),
  setTrackDefaultChordVoicing: (trackId, voicing) =>
    set((state) => ({
      tracks: state.tracks.map((t) =>
        t.id === trackId ? { ...t, defaultChordVoicing: voicing } : t
      ),
    })),
  setTrackPitchInterp: (trackId, pitchInterp) =>
    set((state) => ({
      tracks: state.tracks.map((t) => (t.id === trackId ? { ...t, pitchInterp } : t)),
    })),
  setTrackOctave: (trackId, octave) => {
    const clamped = Math.max(-4, Math.min(4, Math.round(octave)));
    set((state) => propagateTrackUpdate(state, trackId, { octave: clamped }));
  },
  setTrackMutation: (trackId, mutation) => {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(mutation) ? mutation : 0));
    markManualOverride(trackId, 'mutation');
    set((state) => ({
      tracks: state.tracks.map((t) => (t.id === trackId ? { ...t, mutation: clamped } : t)),
    }));
  },
  setTrackGain: (trackId, gain) => {
    const clamped = Math.max(0, Math.min(2, Number.isFinite(gain) ? gain : 1));
    markManualOverride(trackId, 'gain');
    set((state) => propagateTrackUpdate(state, trackId, { gain: clamped }));
  },
  setTrackFxSend: (trackId, fxSend) => {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(fxSend) ? fxSend : 0));
    markManualOverride(trackId, 'fxSend');
    set((state) => propagateTrackUpdate(state, trackId, { fxSend: clamped }));
  },
  setTrackPan: (trackId, pan) => {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(pan) ? pan : 0.5));
    markManualOverride(trackId, 'pan');
    set((state) => propagateTrackUpdate(state, trackId, { pan: clamped }));
  },
  setTrackFilterCutoff: (trackId, cutoff) => {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(cutoff) ? cutoff : 1));
    markManualOverride(trackId, 'filterCutoff');
    set((state) => propagateTrackUpdate(state, trackId, { filterCutoff: clamped }));
  },
  setTrackFilterResonance: (trackId, resonance) => {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(resonance) ? resonance : 0));
    markManualOverride(trackId, 'filterResonance');
    set((state) => propagateTrackUpdate(state, trackId, { filterResonance: clamped }));
  },
  setTrackRate: (trackId, rate) =>
    set((state) => ({
      tracks: state.tracks.map((t) => (t.id === trackId ? { ...t, rate } : t)),
    })),
  setTrackLockTiming: (trackId, lockTiming, everywhere = false) =>
    set((state) => {
      if (!everywhere) {
        return { tracks: state.tracks.map((t) => (t.id === trackId ? { ...t, lockTiming } : t)) };
      }
      const lock = (tracks: Track[]) =>
        tracks.map((t) => (t.id === trackId ? { ...t, lockTiming } : t));
      const lockBanks = (banks: (BankSlot | null)[]) =>
        banks.map((b) => (b ? { ...b, tracks: lock(b.tracks) } : b));
      return {
        tracks: lock(state.tracks),
        banks: lockBanks(state.banks),
        composition: {
          ...state.composition,
          scenes: state.composition.scenes.map((c) =>
            c ? { ...c, tracks: lock(c.tracks), banks: lockBanks(c.banks) } : c,
          ),
        },
      };
    }),
  setTrackRowRatchet: (trackId, rowRatchet) => {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(rowRatchet) ? rowRatchet : 0));
    markManualOverride(trackId, 'rowRatchet');
    set((state) => ({
      tracks: state.tracks.map((t) => (t.id === trackId ? { ...t, rowRatchet: clamped } : t)),
    }));
  },
  setTrackArpOn: (trackId, on) =>
    set((state) => ({
      tracks: state.tracks.map((t) =>
        t.id === trackId ? { ...t, arpConfig: { on } } : t
      ),
    })),
  setTrackOutput: (trackId, output) =>
    set((state) => propagateTrackUpdate(state, trackId, { output })),
  clearTrack: (trackId) =>
    set((state) => ({
      tracks: state.tracks.map((t) =>
        t.id === trackId
          ? { ...t, steps: emptySteps(), euclidean: { hits: 0, rotation: 0 }, lastPitch: 0 }
          : t
      ),
    })),
  commitMutationOverlay: () => {
    set((state) => ({
      tracks: state.tracks.map((track) => {
        if (track.mutation === 0) return track;
        const steps = track.steps.map((step, i) => {
          const ov = getOverlay(track.id, i);
          if (!ov) return step;
          return { ...step, on: ov.on, velocity: ov.velocity, pitch: ov.pitch, gate: ov.gate };
        });
        return { ...track, steps, mutation: 0 };
      }),
    }));
    clearOverlay();
  },
  setTrackMute: (trackId, mute) =>
    set((state) => {
      const tracks = state.tracks.map((t) => (t.id === trackId ? { ...t, mute } : t));
      // While song mode is engaged, a manual/hardware channel mute is captured
      // into the live row's authored mask — muting anywhere edits the same
      // state the arrangement plays back.
      if (!state.arrangement.active) return { tracks };
      const li = state.arrangement.displayCursor;
      const rows = state.arrangement.rows.map((r, i) => {
        if (i !== li) return r;
        const has = r.mutes.includes(trackId);
        if (mute && !has) return { ...r, mutes: [...r.mutes, trackId] };
        if (!mute && has) return { ...r, mutes: r.mutes.filter((t) => t !== trackId) };
        return r;
      });
      return { tracks, arrangement: { ...state.arrangement, rows } };
    }),
  setTrackSolo: (trackId, solo) =>
    set((state) => ({
      tracks: state.tracks.map((t) => (t.id === trackId ? { ...t, solo } : t)),
    })),
  setTrackInputArmed: (trackId, armed) =>
    set((state) => {
      const section = state.tracks.find((t) => t.id === trackId)?.section;
      return {
        tracks: state.tracks.map((t) => {
          if (t.id === trackId) return { ...t, inputArmed: armed };
          // Melodic arm is SINGLE-target — the MIDI keyboard records one melodic
          // track, so arming one disarms the other melodic tracks. Drum arm is
          // MULTI — the Launchpad drum page finger-drums many channels at once,
          // so arming a drum leaves other drums alone. The two sections never
          // interfere with each other's arm state.
          if (armed && section === 'melodic' && t.section === 'melodic') {
            return t.inputArmed ? { ...t, inputArmed: false } : t;
          }
          return t;
        }),
      };
    }),
  setMidiRecInputPort: (port) => {
    writePersistedString(LS_MIDI_REC_INPUT, port);
    set({ midiRecInputPort: port });
  },
  setMidiRecByChannel: (midiRecByChannel) => {
    writePersistedString(LS_MIDI_REC_BY_CHANNEL, midiRecByChannel ? '1' : null);
    set({ midiRecByChannel });
  },
  setSongTitle: (name) =>
    set({ songTitle: name && name.trim() ? name.trim() : null }),
  setTrackLength: (trackId, length) => {
    const safe = Number.isFinite(length) ? Math.floor(length) : DEFAULT_LENGTH;
    const clamped = Math.max(1, Math.min(MAX_STEPS, safe));
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const maxPage = Math.max(0, Math.ceil(clamped / PAGE_SIZE) - 1);
        const eHits = Math.min(t.euclidean.hits, clamped);
        const eRotation = clamped > 0 ? t.euclidean.rotation % clamped : 0;
        return {
          ...t,
          length: clamped,
          viewPage: Math.min(t.viewPage, maxPage),
          euclidean: { hits: eHits, rotation: eRotation },
        };
      }),
    }));
  },
  setTrackPage: (trackId, page) =>
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const maxPage = Math.max(0, Math.ceil(t.length / PAGE_SIZE) - 1);
        const clamped = Math.max(0, Math.min(maxPage, Math.floor(page)));
        return { ...t, viewPage: clamped };
      }),
    })),
  setTrackEuclidean: (trackId, partial) =>
    set((state) => ({
      tracks: state.tracks.map((t) => {
        if (t.id !== trackId) return t;
        const merged = { ...t.euclidean, ...partial };
        const len = t.length;
        const eHits = Math.max(
          0,
          Math.min(len, Number.isFinite(merged.hits) ? Math.floor(merged.hits) : 0)
        );
        const eRotation =
          len > 0
            ? (((Number.isFinite(merged.rotation) ? Math.floor(merged.rotation) : 0) % len) +
                len) %
              len
            : 0;
        const pattern = euclidean(len, eHits, eRotation);
        const newSteps = t.steps.map((s, i) =>
          i < len ? { ...s, on: pattern[i] ?? false } : s
        );
        return {
          ...t,
          euclidean: { hits: eHits, rotation: eRotation },
          steps: newSteps,
        };
      }),
    })),
  setGlobalStep: (globalStep) => set({ globalStep }),
  setPlaying: (playing) =>
    set((state) => ({
      playing,
      // queued bank swaps only make sense while transport is running.
      // Dropping pending on stop avoids a stale queue firing on next play.
      pendingBank: playing ? state.pendingBank : null,
      // On stop, reset the phase counters. The scheduler resets its own
      // currentStep to 0 on both stop and start (see scheduler.ts), but the
      // store's globalStep stops updating after stop and holds whatever
      // value it had. Without this reset, a bank swap while stopped captures
      // a stale globalStep as sceneStartStep, and the next play (scheduler
      // at currentStep=0) computes a negative sceneStep → negative localStep
      // → dispatch silently skips every step. Visible symptom: pattern
      // doesn't play after stop+bank-swap.
      ...(playing ? {} : { globalStep: 0, sceneStartStep: 0, ghostCompositionStartStep: 0 }),
      // Drop any queued scene swap on stop, matching pendingBank semantics.
      composition: playing
        ? state.composition
        : { ...state.composition, pendingScene: null },
      // The arrangement row's start step is on the same clock — reset it with
      // globalStep so a stop+start doesn't restart the row from a stale origin.
      // The row itself stays put (like activeBank / activeScene do on stop): the
      // channels still carry this row's mute mask and bank, and nothing
      // re-lands row 0 on play, so rewinding the cursor here (2026-09-08) left
      // the panel on row 0 while the last row's bank and mutes kept sounding.
      arrangement: playing ? state.arrangement : { ...state.arrangement, cursorStartStep: 0 },
    })),
  snapBank: (i) => {
    if (i < 0 || i >= BANK_SLOT_COUNT) return;
    set((state) => {
      const prev = state.banks[i];
      const next = state.banks.slice();
      const fresh = snapshotBank(state, i);
      // snapshotBank rebuilds the slot from the live pattern (tracks +
      // macros + entropy) and drops per-bank METADATA that isn't part of
      // the pattern: the user's dwell-length override and the recipe tag.
      // Carry them over so re-snapping a bank to save step edits doesn't
      // reset its pattern-length override back to 'auto'.
      if (prev?.dwellBars !== undefined) fresh.dwellBars = prev.dwellBars;
      if (prev?.recipe !== undefined) fresh.recipe = prev.recipe;
      next[i] = fresh;
      if (!state.written) return { banks: next };
      // Printing is the one way to write the song while performing: the slot
      // goes into the stored scene and the written song too.
      // The stored slot keeps the scene's own levels: a pattern print is notes
      // and sounds, a scene print is everything.
      const put = (banks: (BankSlot | null)[], knobs: Track[]) =>
        banks.map((b, k) => (k === i ? { ...fresh, tracks: patternInto(knobs, fresh.tracks) } : b));
      const at = state.composition.activeScene;
      const putScene = (c: Composition): Composition => ({
        ...c,
        scenes: c.scenes.map((sc, k) =>
          sc && k === at
            ? { ...sc, banks: put(sc.banks, sc.tracks), ...(sc.activeBank === i ? { tracks: patternInto(sc.tracks, fresh.tracks) } : {}) }
            : sc,
        ),
      });
      const w = state.written;
      const here = w.composition.activeScene === at;
      return {
        banks: next,
        composition: putScene(state.composition),
        written: {
          ...w,
          composition: putScene(w.composition),
          ...(here ? { banks: put(w.banks, w.tracks) } : {}),
          ...(here && w.activeBank === i ? { tracks: patternInto(w.tracks, fresh.tracks) } : {}),
        },
      };
    });
  },
  queueBank: (i, source = 'manual') => {
    if (i < 0 || i >= BANK_SLOT_COUNT) return;
    const state = useSequencerStore.getState();
    const slot = state.banks[i];
    if (!slot) return;
    if (i === state.activeBank) return;
    // In EDIT the outgoing bank's edits are kept at the moment of the swap
    // (applyBankSlot), so changes made while a swap is queued count too.
    if (!state.playing) {
      // Stopped path: globalStep is 0 after setPlaying(false) reset, so
      // sceneStartStep also lands at 0. Next play tick: sceneStep = 0.
      // No queue-stage log entry — the commit entry covers it.
      applyBankSlot(set, i, slot, state.globalStep);
      return;
    }
    set({ pendingBank: i });
    if (source === 'manual') {
      let nonce = '';
      while (nonce.length < 12) {
        nonce += Math.random().toString(16).slice(2);
      }
      nonce = nonce.slice(0, 12).toUpperCase();
      useSequencerStore.getState().pushGhostPickEvent({
        kind: 'manual',
        globalStep: state.globalStep,
        slot: i,
        nonce,
      });
    }
  },
  // Plain-click on an empty slot — materialize a blank pattern that
  // inherits band identity (track sources, mix knobs) from the currently
  // active state but clears all step authoring and resets pattern-shape
  // params. Unblocks "click into an empty pattern and start from there"
  // without forcing the user to author the whole bank first then shift-snap.
  startBlankBank: (i) => {
    if (i < 0 || i >= BANK_SLOT_COUNT) return;
    const state = useSequencerStore.getState();
    if (state.banks[i]) return;
    const blankTracks: Track[] = state.tracks.map((t) => ({
      ...t,
      steps: emptySteps(),
      length: DEFAULT_LENGTH,
      rate: '1/16',
      lockTiming: false,
      mutation: 0,
      rowRatchet: 0,
      viewPage: 0,
      euclidean: { hits: 0, rotation: 0 },
      lastPitch: 0,
    }));
    const blankMacros: BankMacros = {
      density: 0.5,
      chaos: 0.5,
      motion: 0.5,
      drift: 1,
      tension: 0.5,
      voicing: 0,
    };
    const newSlot: BankSlot = {
      tracks: blankTracks,
      macros: blankMacros,
      kind: i >= TRANSITION_SLOT_START ? 'transition' : 'scene',
    };
    newSlot.entropy = bankEntropyTotal(newSlot);
    const banks = state.banks.slice();
    banks[i] = newSlot;
    if (!state.playing) {
      set({ banks });
      applyBankSlot(set, i, newSlot, state.globalStep);
    } else {
      set({ banks, pendingBank: i });
    }
  },
  clearBank: (i) => {
    if (i < 0 || i >= BANK_SLOT_COUNT) return;
    set((state) => {
      const next = state.banks.slice();
      next[i] = null;
      return {
        banks: next,
        // Clearing the pattern you're on leaves its notes on the grid, attached
        // to no slot, so the next swap doesn't write them straight back.
        activeBank: state.activeBank === i ? null : state.activeBank,
        pendingBank: state.pendingBank === i ? null : state.pendingBank,
      };
    });
  },
  setBankDwell: (i, bars) => {
    if (i < 0 || i >= BANK_SLOT_COUNT) return;
    set((state) => {
      const slot = state.banks[i];
      if (!slot) return {};
      const next = state.banks.slice();
      let updated: BankSlot;
      if (bars === null || !Number.isFinite(bars)) {
        const { dwellBars: _drop, ...rest } = slot;
        void _drop;
        updated = rest;
      } else {
        updated = { ...slot, dwellBars: Math.max(1, Math.min(1024, Math.floor(bars))) };
      }
      next[i] = updated;
      return { banks: next, ...mirrorBankSlotIntoActiveScene(state, i, updated) };
    });
  },
  // Insert-and-shift reorder within the scene-slot range (0..TRANSITION_SLOT_START).
  // Banks between `from` and `to` slide by one to fill the gap and create the
  // insertion point. activeBank and pendingBank follow the shift so the user's
  // queued / playing state stays consistent. Transition slots (14/15) are not
  // touched — they're a separate region for user-triggered breaks.
  moveBank: (from, to) => {
    set((state) => {
      if (from === to) return {};
      if (from < 0 || from >= TRANSITION_SLOT_START) return {};
      if (to < 0 || to >= TRANSITION_SLOT_START) return {};
      const moved = state.banks[from];
      if (!moved) return {};
      const banks = state.banks.slice();
      if (from < to) {
        // Moving right: pull items between left by one.
        for (let i = from; i < to; i++) banks[i] = banks[i + 1];
      } else {
        // Moving left: push items between right by one.
        for (let i = from; i > to; i--) banks[i] = banks[i - 1];
      }
      banks[to] = moved;

      const shiftIndex = (idx: number | null): number | null => {
        if (idx === null) return null;
        if (idx === from) return to;
        if (from < to && idx > from && idx <= to) return idx - 1;
        if (from > to && idx >= to && idx < from) return idx + 1;
        return idx;
      };

      return {
        banks,
        activeBank: shiftIndex(state.activeBank),
        pendingBank: shiftIndex(state.pendingBank),
        // Arrangement rows reference banks by slot index — follow the shift
        // so authored rows keep pointing at the same pattern.
        arrangement: {
          ...state.arrangement,
          rows: state.arrangement.rows.map((r) => ({
            ...r,
            bank: shiftIndex(r.bank) ?? r.bank,
          })),
        },
      };
    });
  },
  commitPendingBank: (atGlobalStep) => {
    const state = useSequencerStore.getState();
    const i = state.pendingBank;
    if (i === null) return;
    const slot = state.banks[i];
    if (!slot) {
      set({ pendingBank: null });
      return;
    }
    applyBankSlot(set, i, slot, atGlobalStep);
    // Song mode: the leading `cursor` now points at the row whose pattern just
    // became audible, so sync the UI playhead to it (no-op when not in song)
    // and project that row's authored mute mask onto the channels.
    if (state.arrangement.active) {
      set((s) => ({
        arrangement: { ...s.arrangement, displayCursor: s.arrangement.cursor },
      }));
      useSequencerStore.getState().applyArrangementRowMutes(
        useSequencerStore.getState().arrangement.cursor,
      );
    }
  },
  snapScene: (i) => {
    if (i < 0 || i >= COMPOSITION_SLOT_COUNT) return;
    set((state) => {
      const name = state.composition.scenes[i]?.name;
      const scene: Scene = {
        ...(name !== undefined ? { name } : {}),
        tracks: state.tracks.map(cloneTrack),
        // Fold the live pattern into the active bank slot so the snapped
        // scene captures current on-screen step edits (auto-save).
        banks: banksWithLiveActiveBank(state).map((b) =>
          b
            ? { ...b, tracks: b.tracks.map(cloneTrack), macros: { ...b.macros } }
            : null,
        ),
        activeBank: state.activeBank,
        macros: {
          density: state.density,
          chaos: state.chaos,
          motion: state.motion,
          drift: state.drift,
          tension: state.tension,
          voicing: state.voicing,
        },
        sceneGraph: { ...state.sceneGraph },
      };
      const scenes = state.composition.scenes.slice();
      scenes[i] = scene;
      const w = state.written;
      if (w) {
        const wScenes = w.composition.scenes.slice();
        wScenes[i] = { ...scene, sceneGraph: { ...scene.sceneGraph, enabled: false } };
        const here = w.composition.activeScene === i;
        return {
          composition: { ...state.composition, scenes },
          written: {
            ...w,
            composition: { ...w.composition, scenes: wScenes },
            ...(here ? { tracks: scene.tracks, banks: scene.banks, activeBank: scene.activeBank } : {}),
          },
        };
      }
      // The first print of a song with no scene yet: what's on screen now IS
      // this scene. Without this, later edits belonged to no scene and a save
      // wrote the older print instead of them.
      const activeScene = state.composition.activeScene ?? i;
      return { composition: { ...state.composition, scenes, activeScene } };
    });
  },
  loadScene: (i) => {
    const state = useSequencerStore.getState();
    if (i < 0 || i >= COMPOSITION_SLOT_COUNT) return;
    const scene = state.composition.scenes[i];
    if (!scene) return;
    if (i === state.composition.activeScene) return;
    // In EDIT the outgoing scene's edits are kept at the moment of the swap
    // (applyScene); in PERFORM they're dropped.
    if (!state.playing) {
      // Stopped path: apply immediately, same convention as queueBank.
      applyScene(set, i, scene, state.globalStep);
      return;
    }
    // Playing: queue for next bar boundary so the swap lands atomically
    // alongside any bank commit at the same boundary.
    set((s) => ({
      composition: { ...s.composition, pendingScene: i },
    }));
  },
  commitPendingScene: (atGlobalStep) => {
    const state = useSequencerStore.getState();
    const i = state.composition.pendingScene;
    if (i === null) return;
    const scene = state.composition.scenes[i];
    if (!scene) {
      set((s) => ({ composition: { ...s.composition, pendingScene: null } }));
      return;
    }
    applyScene(set, i, scene, atGlobalStep);
    // Song-mode cross-scene engagement: applyScene just reset activeBank to the
    // scene's saved default, so land the row's addressed bank within the now-
    // live scene (same bar boundary — scene commit then bank, atomic).
    const tgtBank = useSequencerStore.getState().pendingArrangementBank;
    if (tgtBank !== null) {
      const slot = useSequencerStore.getState().banks[tgtBank];
      if (slot) applyBankSlot(set, tgtBank, slot, atGlobalStep);
      set({ pendingArrangementBank: null });
    }
    // Cross-scene song row just became audible — sync the UI playhead to the
    // leading cursor and project its mute mask (see commitPendingBank).
    if (state.arrangement.active) {
      set((s) => ({
        arrangement: { ...s.arrangement, displayCursor: s.arrangement.cursor },
      }));
      useSequencerStore.getState().applyArrangementRowMutes(
        useSequencerStore.getState().arrangement.cursor,
      );
    }
  },
  setArrangementActive: (active) => {
    const s = useSequencerStore.getState();
    set((st) => ({ arrangement: { ...st.arrangement, active } }));
    // Engaging song mode jumps to the first row (the section loop's start
    // when one is set) and applies it (immediate when stopped; queued when
    // playing). Disengaging just stops driving.
    if (active && s.arrangement.rows.length > 0) {
      const first = arrangementStartRow(s);
      set((st) => ({
        arrangement: {
          ...st.arrangement,
          cursor: first,
          displayCursor: first,
          cursorStartStep: s.globalStep,
        },
      }));
      const row = s.arrangement.rows[first];
      useSequencerStore.getState().engageArrangementTarget(row.scene, row.bank);
      useSequencerStore.getState().applyArrangementRowMutes(first);
    }
  },
  addArrangementRow: () =>
    set((s) => {
      const last = s.arrangement.rows[s.arrangement.rows.length - 1];
      const row: ArrangementRow = {
        scene: s.composition.activeScene ?? 0,
        bank: s.activeBank ?? 0,
        bars: last ? last.bars : 4,
        // Seed from the current channel mute state — a new row assumes the
        // mutes you already have set on the sequencer, so building an
        // arrangement starts from what you're hearing, not a blank slate.
        mutes: s.tracks.filter((t) => t.mute).map((t) => t.id),
      };
      return { arrangement: { ...s.arrangement, rows: [...s.arrangement.rows, row] } };
    }),
  removeArrangementRow: (idx) =>
    set((s) => {
      const rows = s.arrangement.rows.filter((_, i) => i !== idx);
      const clamp = (n: number) => Math.min(n, Math.max(0, rows.length - 1));
      // Keep the section loop on the same rows: shift past the removed row,
      // drop the end (or the whole range) when its own row is the one removed.
      const shift = (n: number) => (n > idx ? n - 1 : n);
      const r = s.arrangementRange;
      const arrangementRange =
        !r || r.start === idx
          ? null
          : { start: shift(r.start), end: r.end === null || r.end === idx ? null : shift(r.end) };
      return {
        arrangementRange,
        arrangement: {
          ...s.arrangement,
          rows,
          cursor: clamp(s.arrangement.cursor),
          displayCursor: clamp(s.arrangement.displayCursor),
        },
      };
    }),
  moveArrangementRow: (idx, dir) =>
    set((s) => {
      const rows = s.arrangement.rows.slice();
      const j = idx + dir;
      if (idx < 0 || idx >= rows.length || j < 0 || j >= rows.length) return {};
      // Lift the row out and drop it at its new position (the rows between
      // shift by one) — the same as a swap for a one-row move.
      rows.splice(j, 0, rows.splice(idx, 1)[0]);
      return { arrangement: { ...s.arrangement, rows } };
    }),
  setArrangementRow: (idx, patch) =>
    set((s) => ({
      arrangement: {
        ...s.arrangement,
        rows: s.arrangement.rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)),
      },
    })),
  toggleArrangementRowMute: (idx, trackId) =>
    set((s) => {
      const rows = s.arrangement.rows.map((r, i) => {
        if (i !== idx) return r;
        const mutes = r.mutes.includes(trackId)
          ? r.mutes.filter((t) => t !== trackId)
          : [...r.mutes, trackId];
        return { ...r, mutes };
      });
      // Editing the live row mirrors straight onto the actual channel mute, so
      // the song view and the sequencer are the same state (not two systems).
      let tracks = s.tracks;
      if (s.arrangement.active && idx === s.arrangement.displayCursor) {
        const muted = rows[idx].mutes.includes(trackId);
        tracks = s.tracks.map((t) => (t.id === trackId ? { ...t, mute: muted } : t));
      }
      return { arrangement: { ...s.arrangement, rows }, tracks };
    }),
  copyArrangementTrack: (fromRow, toRow, trackId) => {
    let wroteLive = false;
    set((s) => {
      const from = s.arrangement.rows[fromRow];
      const to = s.arrangement.rows[toRow];
      if (!from || !to || fromRow === toRow) return {};
      // Where a row's pattern lives — same resolution the song dialog draws
      // from: a saved scene's own bank palette, else the live banks (with the
      // active bank authored live in `tracks`).
      const savedScene = (r: ArrangementRow) =>
        r.scene !== s.composition.activeScene ? s.composition.scenes[r.scene] : null;
      const fromScene = savedScene(from);
      const toScene = savedScene(to);
      const srcTracks = fromScene
        ? fromScene.banks[from.bank]?.tracks
        : from.bank === s.activeBank
          ? s.tracks
          : s.banks[from.bank]?.tracks;
      const src = srcTracks?.find((t) => t.id === trackId);
      if (!src) return {};
      const sameBank =
        from.bank === to.bank && (fromScene ? from.scene : -1) === (toScene ? to.scene : -1);
      // The incoming pattern + instrument, keeping the destination's own
      // channel state: mute/solo, and the band-global mix knobs that bank
      // swaps carry over rather than read from the bank (see applyBankSlot).
      const merge = (dst: Track): Track => ({
        ...cloneTrack(src),
        mute: dst.mute,
        solo: dst.solo,
        inputArmed: dst.inputArmed,
        viewPage: dst.viewPage,
        gain: dst.gain,
        fxSend: dst.fxSend,
        pan: dst.pan,
        filterCutoff: dst.filterCutoff,
        filterResonance: dst.filterResonance,
        octave: dst.octave,
        output: dst.output,
        mutation: dst.mutation,
      });
      const put = (list: Track[]) => list.map((t) => (t.id === trackId ? merge(t) : t));
      const putSlot = (slot: BankSlot): BankSlot => {
        const next = { ...slot, tracks: put(slot.tracks) };
        next.entropy = bankEntropyTotal(next);
        return next;
      };
      let tracks = s.tracks;
      let banks = s.banks;
      let scenes = s.composition.scenes;
      if (!sameBank) {
        if (toScene) {
          const slot = toScene.banks[to.bank];
          if (!slot) return {};
          const sceneBanks = toScene.banks.slice();
          sceneBanks[to.bank] = putSlot(slot);
          scenes = scenes.slice();
          scenes[to.scene] = {
            ...toScene,
            banks: sceneBanks,
            // The scene's own live tracks mirror its active bank.
            tracks: toScene.activeBank === to.bank ? put(toScene.tracks) : toScene.tracks,
          };
        } else {
          const slot = s.banks[to.bank];
          const live = to.bank === s.activeBank;
          if (!slot && !live) return {};
          if (slot) {
            banks = banks.slice();
            banks[to.bank] = putSlot(slot);
          }
          if (live) {
            tracks = put(tracks);
            wroteLive = true;
          }
        }
      }
      // Dragged in to be heard: unmute it on the target row (mirrored onto the
      // channel when that row is the one playing, like toggleArrangementRowMute).
      const rows = s.arrangement.rows.map((r, i) =>
        i === toRow && r.mutes.includes(trackId)
          ? { ...r, mutes: r.mutes.filter((m) => m !== trackId) }
          : r,
      );
      if (s.arrangement.active && toRow === s.arrangement.displayCursor) {
        tracks = tracks.map((t) => (t.id === trackId && t.mute ? { ...t, mute: false } : t));
      }
      return {
        tracks,
        banks,
        composition: { ...s.composition, scenes },
        arrangement: { ...s.arrangement, rows },
      };
    });
    // The mutation overlay is keyed by track + step index — drop it so the old
    // pattern's mutated outcomes don't land on the new steps.
    if (wroteLive) clearOverlay();
  },
  applyArrangementRowMutes: (rowIdx) =>
    set((s) => {
      const row = s.arrangement.rows[rowIdx];
      if (!row) return {};
      const muted = new Set(row.mutes);
      let changed = false;
      const tracks = s.tracks.map((t) => {
        const m = muted.has(t.id);
        // The row mask is the complete audibility statement in song mode, so
        // it also clears solo: bank snapshots save solo with the track, and a
        // soloed track riding in on a bank swap silenced every other track no
        // matter what the row said (black-eyes.seq, 2026-09-08 — bank 0 came in
        // with t11 soloed AND muted, so its rows played the chord master alone).
        if (t.mute === m && !t.solo) return t;
        changed = true;
        return { ...t, mute: m, solo: false };
      });
      return changed ? { tracks } : {};
    }),
  commitArrangementRow: () => {
    const s = useSequencerStore.getState();
    if (!s.arrangement.active) return;
    if (s.arrangement.displayCursor === s.arrangement.cursor) return;
    set((st) => ({
      arrangement: { ...st.arrangement, displayCursor: st.arrangement.cursor },
    }));
    useSequencerStore.getState().applyArrangementRowMutes(
      useSequencerStore.getState().arrangement.cursor,
    );
  },
  setArrangementCursor: (cursor, cursorStartStep) =>
    set((s) => ({ arrangement: { ...s.arrangement, cursor, cursorStartStep } })),
  setArrangementDisplayCursor: (displayCursor) =>
    set((s) => ({ arrangement: { ...s.arrangement, displayCursor } })),
  setArrangementPendingEnd: (pendingEnd) =>
    set((s) => ({ arrangement: { ...s.arrangement, pendingEnd } })),
  setArrangementLoop: (loop) =>
    set((s) => ({ arrangement: { ...s.arrangement, loop } })),
  setArrangementRange: (arrangementRange) => set({ arrangementRange }),
  engageArrangementTarget: (sceneIdx, bankIdx) => {
    const s = useSequencerStore.getState();
    const crossScene =
      sceneIdx !== s.composition.activeScene && s.composition.scenes[sceneIdx] != null;
    if (!crossScene) {
      // Same scene (or target scene empty) — just engage the bank. queueBank
      // applies immediately when stopped, queues for the next bar when playing.
      s.queueBank(bankIdx, 'auto');
      return;
    }
    if (!s.playing) {
      // Stopped: scene applies immediately, then the bank (banks are now live).
      s.loadScene(sceneIdx, 'ghost');
      useSequencerStore.getState().queueBank(bankIdx, 'auto');
    } else {
      // Playing: queue the scene; commitPendingScene lands the target bank
      // immediately after the scene applies, same bar boundary.
      s.loadScene(sceneIdx, 'ghost');
      set({ pendingArrangementBank: bankIdx });
    }
  },
  clearScene: (i) =>
    set((state) => {
      if (i < 0 || i >= COMPOSITION_SLOT_COUNT) return {};
      const scenes = state.composition.scenes.slice();
      scenes[i] = null;
      return {
        composition: {
          ...state.composition,
          scenes,
          activeScene:
            state.composition.activeScene === i
              ? null
              : state.composition.activeScene,
        },
      };
    }),
  setCompositionEndsAfterLast: (v) =>
    set((state) => ({
      composition: { ...state.composition, endsAfterLast: v },
    })),
  importScene: (scene): number | null => {
    // Read + write in a single set() so the action doesn't reference
    // useSequencerStore.getState() inside the factory — that triggers a
    // circular type dependency through the SequencerState init.
    let idx: number | null = null;
    set((s) => {
      const found = s.composition.scenes.findIndex((sc) => sc === null);
      if (found === -1) return {};
      idx = found;
      const scenes = s.composition.scenes.slice();
      scenes[found] = scene;
      return { composition: { ...s.composition, scenes } };
    });
    return idx;
  },
  snapSong: (i) => {
    if (i < 0 || i >= PERFORMANCE_SLOT_COUNT) return;
    set((live) => {
      const state = writtenState(live);
      // Fold the live working state into the active scene so the captured
      // song reflects current on-screen edits, not the stale snapshot for
      // the scene being edited. Other scenes capture as-is. While
      // performing, the slot gets the song as written.
      const liveScenes = composeLiveActiveScene(state);
      const song: Song = {
        // Preserve the slot's user-assigned title — it's slot metadata,
        // not live state, so re-snapping (incl. the loadSong auto-save
        // snap-back) must carry it over or the title gets wiped. A fresh
        // snap into an empty slot inherits the working song's title.
        name:
          (state.performance.songs[i]?.name ?? state.songTitle) || undefined,
        tracks: state.tracks.map(cloneTrack),
        banks: banksWithLiveActiveBank(state).map((b) =>
          b
            ? { ...b, tracks: b.tracks.map(cloneTrack), macros: { ...b.macros } }
            : null,
        ),
        activeBank: state.activeBank,
        macros: {
          density: state.density,
          chaos: state.chaos,
          motion: state.motion,
          drift: state.drift,
          tension: state.tension,
          voicing: state.voicing,
        },
        sceneGraph: { ...state.sceneGraph },
        scenes: liveScenes.map((sc) =>
          sc
            ? {
                ...sc,
                tracks: sc.tracks.map(cloneTrack),
                banks: sc.banks.map((b) =>
                  b
                    ? { ...b, tracks: b.tracks.map(cloneTrack), macros: { ...b.macros } }
                    : null,
                ),
                macros: { ...sc.macros },
                sceneGraph: { ...sc.sceneGraph },
              }
            : null,
        ),
        activeScene: state.composition.activeScene,
        endsAfterLast: state.composition.endsAfterLast,
        bpm: state.bpm,
        rootNote: state.rootNote,
        scale: state.scale,
        lfos: state.lfos.map((l) => ({ ...l, destinations: l.destinations.map((d) => ({ ...d })) })),
        fx: {
          ...pickKeys(state, WRITTEN_FX_KEYS),
          // Hold is a gesture, never part of the song (as in hydrateTape).
          tape: { ...state.tape, hold: false },
          ...songUnits.written(),
        },
        arrangement: {
          ...state.arrangement,
          rows: state.arrangement.rows.map((r) => ({ ...r, mutes: [...r.mutes] })),
          cursor: 0,
          displayCursor: 0,
          cursorStartStep: 0,
          pendingEnd: false,
        },
      };
      const songs = state.performance.songs.slice();
      songs[i] = song;
      return { performance: { ...state.performance, songs } };
    });
  },
  loadSong: (i) => {
    const state = useSequencerStore.getState();
    if (i < 0 || i >= PERFORMANCE_SLOT_COUNT) return;
    const song = state.performance.songs[i];
    if (!song) return;
    if (i === state.performance.activeSong && state.performance.pendingSong === null) return;
    // Auto-save: commit the outgoing song's live edits back into its slot
    // before switching, so authoring across songs never loses work (same
    // rationale as loadScene). Manual switches only — the ghost set
    // advance uses swapSongImmediate, which intentionally skips this so a
    // performance doesn't bake runtime drift into the saved songs.
    const outgoing = state.performance.activeSong;
    if (outgoing !== null && outgoing !== i) {
      useSequencerStore.getState().snapSong(outgoing);
    }
    if (!state.playing) {
      // Stopped: snap immediately. No tail-out needed since nothing's ringing.
      applySong(set, i, song, state.globalStep);
      return;
    }
    // Playing: queue the swap. tickPerformanceTailOut is driven from the
    // scheduler's bar-boundary callback and counts down before commit.
    set((s) => ({
      performance: {
        ...s.performance,
        pendingSong: i,
        tailOutBarsRemaining: Math.max(0, s.performance.tailOutBars),
      },
    }));
  },
  swapSongImmediate: (i, atGlobalStep) => {
    const state = useSequencerStore.getState();
    if (i < 0 || i >= PERFORMANCE_SLOT_COUNT) return;
    const song = state.performance.songs[i];
    if (!song) return;
    // Atomic swap right now — clears any queued pendingSong/tail-out so a
    // half-counted manual queue doesn't fight the autonomous advance.
    applySong(set, i, song, atGlobalStep);
  },
  clearSong: (i) =>
    set((state) => {
      if (i < 0 || i >= PERFORMANCE_SLOT_COUNT) return {};
      const songs = state.performance.songs.slice();
      songs[i] = null;
      const songPaths = state.performance.songPaths.slice();
      songPaths[i] = null;
      return {
        performance: {
          ...state.performance,
          songs,
          songPaths,
          activeSong:
            state.performance.activeSong === i ? null : state.performance.activeSong,
          pendingSong:
            state.performance.pendingSong === i ? null : state.performance.pendingSong,
        },
      };
    }),
  setSongPath: (i, path) =>
    set((state) => {
      if (i < 0 || i >= PERFORMANCE_SLOT_COUNT) return {};
      const songPaths = state.performance.songPaths.slice();
      songPaths[i] = path;
      return { performance: { ...state.performance, songPaths } };
    }),
  moveSong: (from, to) => {
    set((state) => {
      if (from === to) return {};
      if (from < 0 || from >= PERFORMANCE_SLOT_COUNT) return {};
      if (to < 0 || to >= PERFORMANCE_SLOT_COUNT) return {};
      const moved = state.performance.songs[from];
      if (!moved) return {};
      const songs = state.performance.songs.slice();
      const songPaths = state.performance.songPaths.slice();
      const movedPath = songPaths[from];
      if (from < to) {
        for (let j = from; j < to; j++) {
          songs[j] = songs[j + 1];
          songPaths[j] = songPaths[j + 1];
        }
      } else {
        for (let j = from; j > to; j--) {
          songs[j] = songs[j - 1];
          songPaths[j] = songPaths[j - 1];
        }
      }
      songs[to] = moved;
      songPaths[to] = movedPath;
      const shiftIndex = (idx: number | null): number | null => {
        if (idx === null) return null;
        if (idx === from) return to;
        if (from < to && idx > from && idx <= to) return idx - 1;
        if (from > to && idx >= to && idx < from) return idx + 1;
        return idx;
      };
      return {
        performance: {
          ...state.performance,
          songs,
          songPaths,
          activeSong: shiftIndex(state.performance.activeSong),
          pendingSong: shiftIndex(state.performance.pendingSong),
        },
      };
    });
  },
  commitPendingSong: (atGlobalStep) => {
    const state = useSequencerStore.getState();
    const i = state.performance.pendingSong;
    if (i === null) return;
    const song = state.performance.songs[i];
    if (!song) {
      set((s) => ({
        performance: { ...s.performance, pendingSong: null, tailOutBarsRemaining: 0 },
      }));
      return;
    }
    applySong(set, i, song, atGlobalStep);
  },
  tickPerformanceTailOut: () => {
    set((s) => {
      if (s.performance.pendingSong === null) return {};
      if (s.performance.tailOutBarsRemaining <= 0) return {};
      return {
        performance: {
          ...s.performance,
          tailOutBarsRemaining: s.performance.tailOutBarsRemaining - 1,
        },
      };
    });
  },
  setPerformanceAutoAdvance: (on) =>
    set((state) => ({ performance: { ...state.performance, autoAdvance: on } })),
  queueSongAuto: (i) =>
    set((state) => {
      if (i < 0 || i >= PERFORMANCE_SLOT_COUNT || !state.performance.songs[i]) return {};
      if (state.performance.pendingSong !== null) return {};
      return {
        performance: {
          ...state.performance,
          pendingSong: i,
          tailOutBarsRemaining: Math.max(0, state.performance.tailOutBars),
        },
      };
    }),
  setPerformanceTailOutBars: (bars) =>
    set((state) => ({
      performance: {
        ...state.performance,
        tailOutBars: Math.max(0, Math.min(32, Math.floor(Number.isFinite(bars) ? bars : 0))),
      },
    })),
  setPerformanceName: (name) =>
    set((state) => ({
      performance: {
        ...state.performance,
        name: name.trim() ? name : undefined,
      },
    })),
  setSongName: (i, name) =>
    set((state) => {
      if (i < 0 || i >= PERFORMANCE_SLOT_COUNT) return {};
      const song = state.performance.songs[i];
      if (!song) return {};
      const songs = state.performance.songs.slice();
      songs[i] = { ...song, name: name.trim() ? name : undefined };
      return { performance: { ...state.performance, songs } };
    }),
  importSong: (song, path): number | null => {
    let idx: number | null = null;
    set((s) => {
      // A slot whose file is missing still holds its reference: use it last.
      const { songs: all, songPaths: paths } = s.performance;
      let found = all.findIndex((x, i) => x === null && !paths[i]);
      if (found === -1) found = all.findIndex((x) => x === null);
      if (found === -1) return {};
      idx = found;
      const songs = s.performance.songs.slice();
      songs[found] = song;
      const songPaths = s.performance.songPaths.slice();
      songPaths[found] = path ?? null;
      return { performance: { ...s.performance, songs, songPaths } };
    });
    return idx;
  },
  replacePerformance: (next) => {
    // Install the new performance slots.
    set({
      performance: { ...next, pendingSong: null, tailOutBarsRemaining: 0 },
    });
    // Load the active song (or the first populated slot) into the live working
    // state — without this, loading a .seqset never populated its first song.
    // Saves serialize everything at scene 1 / bank 1 (see persist.ts), so a
    // freshly-saved set lands at the top with no load-time reset needed.
    let i = next.activeSong;
    if (i === null || i < 0 || i >= next.songs.length || !next.songs[i]) {
      i = next.songs.findIndex((s) => s !== null);
    }
    const song = i >= 0 ? next.songs[i] : null;
    if (song) {
      applySong(set, i, song, useSequencerStore.getState().globalStep, true);
    }
  },
  // Insert-and-shift reorder for scenes — mirrors moveBank's semantics
  // exactly. Scenes between `from` and `to` slide one position to fill
  // the gap. activeScene + pendingScene follow the shift so the
  // playing / queued state stays consistent across the reorder.
  moveScene: (from, to) => {
    set((state) => {
      if (from === to) return {};
      if (from < 0 || from >= COMPOSITION_SLOT_COUNT) return {};
      if (to < 0 || to >= COMPOSITION_SLOT_COUNT) return {};
      const moved = state.composition.scenes[from];
      if (!moved) return {};
      const scenes = state.composition.scenes.slice();
      if (from < to) {
        for (let i = from; i < to; i++) scenes[i] = scenes[i + 1];
      } else {
        for (let i = from; i > to; i--) scenes[i] = scenes[i - 1];
      }
      scenes[to] = moved;
      const shiftIndex = (idx: number | null): number | null => {
        if (idx === null) return null;
        if (idx === from) return to;
        if (from < to && idx > from && idx <= to) return idx - 1;
        if (from > to && idx >= to && idx < from) return idx + 1;
        return idx;
      };
      return {
        composition: {
          ...state.composition,
          scenes,
          activeScene: shiftIndex(state.composition.activeScene),
          pendingScene: shiftIndex(state.composition.pendingScene),
        },
        // Arrangement rows reference scenes by slot index — follow the shift
        // so authored rows keep pointing at the same scene.
        arrangement: {
          ...state.arrangement,
          rows: state.arrangement.rows.map((r) => ({
            ...r,
            scene: shiftIndex(r.scene) ?? r.scene,
          })),
        },
      };
    });
  },
  // Ghost only runs in PERFORM.
  setSceneGraphEnabled: (enabled) =>
    set((state) =>
      enabled && state.workMode === 'edit' ? {} : withSceneGraphPatch(state, { enabled }),
    ),
  setSceneGraphMinBars: (bars) =>
    set((state) => {
      const next = Math.max(1, Math.min(256, Math.floor(Number.isFinite(bars) ? bars : 1)));
      // Clamp max upward if user drags min past it — keeps the range valid
      // without forcing a separate "invalid" UI state.
      const max = Math.max(state.sceneGraph.maxBars, next);
      return withSceneGraphPatch(state, { minBars: next, maxBars: max });
    }),
  setSceneGraphMaxBars: (bars) =>
    set((state) => {
      const next = Math.max(1, Math.min(256, Math.floor(Number.isFinite(bars) ? bars : 1)));
      const min = Math.min(state.sceneGraph.minBars, next);
      return withSceneGraphPatch(state, { minBars: min, maxBars: next });
    }),
  setSceneGraphTransitionBars: (bars) =>
    set((state) => {
      const next = Math.max(0, Math.min(32, Math.floor(Number.isFinite(bars) ? bars : 0)));
      return withSceneGraphPatch(state, { transitionBars: next });
    }),
  setSceneGraphShape: (shape) =>
    set((state) => {
      if (!SCENE_SHAPES.includes(shape)) return {};
      return withSceneGraphPatch(state, { shape });
    }),
  setSceneGraphPhaseLength: (bars) =>
    set((state) => {
      const next = Math.max(1, Math.min(1024, Math.floor(Number.isFinite(bars) ? bars : 1)));
      return withSceneGraphPatch(state, { phaseLength: next });
    }),
  setSceneGraphBankOrderMode: (mode) =>
    set((state) => {
      if (mode !== 'entropy' && mode !== 'sequence') return {};
      return withSceneGraphPatch(state, { bankOrderMode: mode });
    }),
  setGhostDisplay: (remaining, target) =>
    set({ ghostBarsRemaining: remaining, ghostTargetBars: target }),
  setGhostCompositionStart: (step) =>
    set({ ghostCompositionStartStep: Math.max(0, Math.floor(step)) }),
  pushGhostPickEvent: (entry) => {
    set((s) => {
      const next = s.ghostPickLog.concat(entry);
      // Cap at GHOST_PICK_LOG_LIMIT — slice the head if we've crossed.
      if (next.length > GHOST_PICK_LOG_LIMIT) {
        next.splice(0, next.length - GHOST_PICK_LOG_LIMIT);
      }
      return { ghostPickLog: next };
    });
    emitStreamEvent({
      kind: 'ghost',
      label: ghostPickLabel(entry),
      subkind: entry.kind,
    });
  },
  // Decorate the most-recent commit log entry with its dwell decision.
  // tickBar rolls the dwell AFTER applyBankSlot commits the swap, so the
  // 'commit' entry for this slot is the most-recent push. Slot match
  // guards against a stray update tagging an unrelated entry.
  setDwellOnLastBankChange: (slot, dwellBars) =>
    set((s) => {
      if (s.ghostPickLog.length === 0) return {};
      const last = s.ghostPickLog[s.ghostPickLog.length - 1];
      if (last.kind !== 'commit') return {};
      if (last.slot !== slot) return {};
      const next = s.ghostPickLog.slice();
      next[next.length - 1] = { ...last, dwellBars };
      return { ghostPickLog: next };
    }),
  clearGhostPickLog: () => set({ ghostPickLog: [] }),
  pushToast: (t) =>
    set((s) => ({
      toasts: s.toasts.concat({
        ...t,
        id: `toast-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        createdAt: Date.now(),
      }),
    })),
  dismissToast: (id) =>
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
  // Batched partial macro write — single set() so subscribers fire once
  // regardless of how many fields the caller updates. Used by the ghost's
  // per-bar lerp (writes 4 — density excluded) and density drift (writes 1).
  // Manual UI knobs keep using the individual setDensity/setMotion/etc.
  // setters; this is ghost-side machinery.
  setMacros: (m) => {
    const next: Partial<Pick<SequencerState, 'density' | 'chaos' | 'motion' | 'drift' | 'tension' | 'voicing'>> = {};
    if (m.density !== undefined) next.density = clamp01(m.density);
    if (m.chaos !== undefined) next.chaos = clamp01(m.chaos);
    if (m.motion !== undefined) next.motion = clamp01(m.motion, 0.5);
    if (m.drift !== undefined) next.drift = clamp01(m.drift, 1);
    if (m.tension !== undefined) next.tension = clamp01(m.tension);
    if (m.voicing !== undefined) next.voicing = clamp01(m.voicing);
    set(next);
  },
}));

// Patch select for tracks whose instrument, routing or program differs from the
// one they replaced.
function firePatchChanges(prevTracks: Track[]): void {
  const prevById = new Map(prevTracks.map((t) => [t.id, t]));
  const { tracks: swapped, midiOutDeviceId } = useSequencerStore.getState();
  for (const t of swapped) {
    const prev = prevById.get(t.id);
    const same =
      prev &&
      prev.source.kind === t.source.kind &&
      (prev.source.kind === 'empty' || prev.source.id === (t.source as { id: string }).id) &&
      prev.midi.portName === t.midi.portName &&
      prev.midi.channel === t.midi.channel &&
      prev.midi.program === t.midi.program &&
      prev.midi.bankMSB === t.midi.bankMSB &&
      prev.midi.bankLSB === t.midi.bankLSB;
    if (!same) fireTrackProgramChange(t, midiOutDeviceId);
  }
}

// A pattern written into tracks that keep their own band-wide knobs.
function patternInto(into: Track[], from: Track[]): Track[] {
  const byId = new Map(into.map((t) => [t.id, t]));
  return from.map((f) => {
    const t = byId.get(f.id);
    const c = cloneTrack(f);
    return t
      ? {
          ...c, gain: t.gain, fxSend: t.fxSend, pan: t.pan, filterCutoff: t.filterCutoff,
          filterResonance: t.filterResonance, octave: t.octave, output: t.output, mutation: t.mutation,
        }
      : c;
  });
}

type StoreSet = (
  partial: Partial<SequencerState> | ((state: SequencerState) => Partial<SequencerState>)
) => void;

// Back to EDIT: the song as written, at the bank and scene you're on, without
// stopping the transport.
function restoreWritten(set: StoreSet, s: SequencerState, w: WrittenSong): void {
  const at = s.composition.activeScene;
  const scene = at !== null ? w.composition.scenes[at] : null;
  const src = scene ?? w;
  const bank = s.activeBank !== null && src.banks[s.activeBank] ? s.activeBank : src.activeBank;
  const slot = bank !== null ? src.banks[bank] : null;
  const onWritten = !scene || at === w.composition.activeScene;
  const tracks =
    onWritten && bank === w.activeBank
      ? w.tracks.map(cloneTrack)
      : slot
        ? patternInto(src.tracks, slot.tracks)
        : src.tracks.map(cloneTrack);
  const rows = w.arrangement.rows.length;
  const clamp = (n: number) => Math.max(0, Math.min(n, rows - 1));
  const songOn = w.arrangement.active && !s.arrangement.active;
  set({
    ...w,
    workMode: 'edit',
    written: null,
    tracks: withInputArm(s.tracks, tracks),
    banks: src.banks,
    activeBank: bank,
    pendingBank: null,
    pendingArrangementBank: null,
    freeze: false,
    sceneGraph: { ...src.sceneGraph, enabled: false },
    composition: { ...w.composition, activeScene: scene ? at : w.composition.activeScene, pendingScene: null },
    arrangement: {
      ...w.arrangement,
      active: s.arrangement.active && w.arrangement.active,
      cursor: clamp(s.arrangement.cursor),
      displayCursor: clamp(s.arrangement.displayCursor),
      cursorStartStep: s.arrangement.cursorStartStep,
      pendingEnd: s.arrangement.pendingEnd,
    },
  });
  clearOverlay();
  unfreezeLFOs();
  resetPadDrift();
  resetBranchWalk();
  resetStepAccumulators();
  resetChordContext(w.rootNote, w.scale);
  firePatchChanges(s.tracks);
  const st = useSequencerStore.getState();
  if (songOn) st.setArrangementActive(true);
  else if (st.arrangement.active) st.applyArrangementRowMutes(st.arrangement.displayCursor);
}

function applyBankSlot(
  set: (
    partial:
      | Partial<SequencerState>
      | ((state: SequencerState) => Partial<SequencerState>)
  ) => void,
  i: number,
  slot: BankSlot,
  atGlobalStep: number
): void {
  // Atomic swap: tracks + activeBank + pendingBank + freeze + the scene phase
  // reference all land in one set() so the scheduler's onStep callback can
  // never read mid-swap. (Macros are NOT swapped — they're global, see below.)
  // sceneStartStep = scheduler's current
  // globalStep (passed in by caller, NOT read from store — the store's
  // globalStep is the AUDIBLE step which lags the scheduled step by the
  // lookahead). Each scene's tracks then start at their own step 0 from
  // this moment — necessary for polyrhythmic content (length 11/13/etc)
  // which otherwise picks up mid-cycle at swap moments.
  //
  // Global-knob preservation: per-track mix knobs (gain / fxSend / pan /
  // filterCutoff / filterResonance / octave), hardware routing (output),
  // AND mutation carry forward from the current active tracks onto the swap
  // target. The bank's stored values for those fields are ignored — these are
  // band-global identity / live expression, not per-pattern state. mutation
  // joined this set 2026-05-29: it's a global live control (rideable via the
  // XL3 + the reworked mutation engine), not authored per pattern. Remaining
  // pattern fields (steps / length / rowRatchet / rate / lockTiming /
  // euclidean) come from the bank as before.
  if (useSequencerStore.getState().workMode === 'edit') {
    set((s) => ({ banks: banksWithLiveActiveBank(s) }));
  }
  const currentTracks = useSequencerStore.getState().tracks;
  const globalsById = new Map<string, Partial<Track>>();
  for (const t of currentTracks) {
    globalsById.set(t.id, {
      gain: t.gain,
      fxSend: t.fxSend,
      pan: t.pan,
      filterCutoff: t.filterCutoff,
      filterResonance: t.filterResonance,
      octave: t.octave,
      output: t.output,
      mutation: t.mutation,
    });
  }
  const mergedTracks = slot.tracks.map((bankTrack) => {
    const cloned = cloneTrack(bankTrack);
    const globals = globalsById.get(cloned.id);
    return globals ? { ...cloned, ...globals } : cloned;
  });
  set({
    tracks: withInputArm(currentTracks, mergedTracks),
    // Macros (density/chaos/motion/drift/tension) are GLOBAL live controls —
    // NOT restored from the bank on swap (2026-05-29). Patterns are authored
    // at their intended density; the macros are the runtime expression layer
    // the user (XL3) and Ghost ride, so they persist across bank swaps. The
    // bank still stores a macros snapshot for save-compat, but it's vestigial:
    // never read back here, and bank entropy is step-based (entropy.ts), not
    // macro-based. (Scenes/songs DO still load their macros — a scene/song is
    // a deliberate composed section/piece, not a pattern swap.)
    activeBank: i,
    pendingBank: null,
    freeze: false,
    sceneStartStep: atGlobalStep,
  });
  // Mutation overlay is keyed by trackId+index and would otherwise apply the
  // previous pattern's mutated outcomes to the new pattern's steps. Freeze
  // captures the same overlay — drop it for the same reason.
  clearOverlay();
  unfreezeLFOs();
  // Patch select for the incoming pattern: a track whose instrument, routing
  // or program/bank differs from the one it replaces gets its PC now (used
  // to wait for the next transport start). Unchanged tracks send nothing —
  // a repeated PC reloads the patch and cuts held notes on a lot of synths.
  firePatchChanges(currentTracks);
  // Pad voicing-drift counters are keyed by trackId. Reset so a swapped-in
  // pattern's drift cadence starts fresh rather than mid-cycle from the
  // previous pattern's trigger count.
  resetPadDrift();
  resetBranchWalk();
  resetStepAccumulators();
  // Per-track filter state intentionally KEEPS across bank swaps. trackIds
  // are stable (compose / variant preserve t.id), and the App.tsx RAF
  // bridge slews cutoff/resonance/fxSend to the new bank's per-track
  // values — so a reset here would only buy us cutting off in-flight
  // sample tails for tracks that survive the swap.

  // Commit-stage log entry. The matching queue-stage entry (auto or
  // manual) was pushed earlier by pickNextBank or queueBank; this is the
  // "pattern N · active" pair that confirms the audible swap. Determine
  // trigger by walking back to the most-recent queue-stage entry for this
  // slot within the 1-bar window (32 globalSteps).
  const post = useSequencerStore.getState();
  const log = post.ghostPickLog;
  let trigger: 'auto' | 'manual' = 'manual';
  for (let j = log.length - 1; j >= 0; j--) {
    const e = log[j];
    if (atGlobalStep - e.globalStep > 32) break;
    if ((e.kind === 'auto' || e.kind === 'manual') && e.slot === i) {
      trigger = e.kind;
      break;
    }
  }
  post.pushGhostPickEvent({
    kind: 'commit',
    globalStep: atGlobalStep,
    slot: i,
    trigger,
  });
}

// Write-through helpers — scene-level edits (sceneGraph + per-bank dwell)
// live on both the working state and the active scene's snapshot, so
// switching scenes and returning preserves the user's authoring intent.
// No-op when no scene is active or the active slot is empty (edits still
// land in working state; user can shift-click to snap a new scene).
function withSceneGraphPatch(
  state: SequencerState,
  patch: Partial<SceneGraphConfig>
): Partial<SequencerState> {
  const sceneGraph = { ...state.sceneGraph, ...patch };
  const i = state.composition.activeScene;
  if (i === null) return { sceneGraph };
  const scene = state.composition.scenes[i];
  if (!scene) return { sceneGraph };
  const scenes = state.composition.scenes.slice();
  scenes[i] = { ...scene, sceneGraph: { ...sceneGraph } };
  return { sceneGraph, composition: { ...state.composition, scenes } };
}

function mirrorBankSlotIntoActiveScene(
  state: SequencerState,
  slotIdx: number,
  slot: BankSlot
): Partial<SequencerState> {
  const i = state.composition.activeScene;
  if (i === null) return {};
  const scene = state.composition.scenes[i];
  if (!scene) return {};
  const sceneSlot = scene.banks[slotIdx];
  if (!sceneSlot) return {};
  const sceneBanks = scene.banks.slice();
  // Only carry dwellBars across — the bank's tracks/macros/name belong to
  // the scene's own authoring history, not the live working banks.
  if (slot.dwellBars === undefined) {
    const { dwellBars: _drop, ...rest } = sceneSlot;
    void _drop;
    sceneBanks[slotIdx] = rest;
  } else {
    sceneBanks[slotIdx] = { ...sceneSlot, dwellBars: slot.dwellBars };
  }
  const scenes = state.composition.scenes.slice();
  scenes[i] = { ...scene, banks: sceneBanks };
  return { composition: { ...state.composition, scenes } };
}

// Atomic scene swap. Unlike bank swap (which preserves band identity for
// per-track mix knobs), scene swap loads EVERYTHING per-scene fresh:
// voice assignments, per-track mix, banks, macros, sceneGraph. Truly
// global state (bpm, scale, master FX, LFOs) is left untouched per the
// composition-layer design. Filter graphs stay connected — sample tails
// from the outgoing scene ring through naturally.
function applyScene(
  set: (
    partial:
      | Partial<SequencerState>
      | ((state: SequencerState) => Partial<SequencerState>)
  ) => void,
  i: number,
  scene: Scene,
  atGlobalStep: number
): void {
  if (useSequencerStore.getState().workMode === 'edit') {
    set((s) => ({ composition: { ...s.composition, scenes: composeLiveActiveScene(s) } }));
  }
  set((state) => ({
    tracks: withInputArm(state.tracks, scene.tracks.map(cloneTrack)),
    banks: scene.banks.map((b) =>
      b
        ? { ...b, tracks: b.tracks.map(cloneTrack), macros: { ...b.macros } }
        : null,
    ),
    activeBank: scene.activeBank,
    pendingBank: null,
    // Macros are GLOBAL — NOT restored on scene swap (2026-05-29), same as
    // bank swap (applyBankSlot). The live macro layer (density/chaos/motion/
    // drift/tension) persists across scenes; the scene's stored macros are
    // vestigial save-compat data. Loading a project restores macros from the
    // top-level persisted value (exportProject/importProject), not per-scene.
    // Ghost enabled is a session-level toggle, not per-scene state — preserve
    // the user's current on/off choice across scene loads regardless of what
    // was captured in the scene's snapshot.
    sceneGraph: { ...scene.sceneGraph, enabled: state.sceneGraph.enabled },
    sceneStartStep: atGlobalStep,
    // Reset ghost arc clock — new scene starts a fresh shape phase
    ghostCompositionStartStep: atGlobalStep,
    freeze: false,
    composition: { ...state.composition, activeScene: i, pendingScene: null },
  }));
  // Mutation overlay keyed by trackId+index → outgoing scene's mutated
  // outcomes mustn't apply to the new scene's steps. Same rationale as
  // applyBankSlot's clearOverlay call.
  clearOverlay();
  unfreezeLFOs();
  resetPadDrift();
  resetBranchWalk();
  resetStepAccumulators();
  useSequencerStore.getState().pushGhostPickEvent({
    kind: 'scene',
    globalStep: atGlobalStep,
    slot: i,
  });
}

// Returns the composition's scenes with the ACTIVE scene replaced by a
// fresh snapshot of the live working state. The active scene is edited
// in place via the live state; its stored snapshot goes stale the moment
// anything changes. Callers that capture/serialize a composition use this
// so the active scene reflects current edits (auto-save). Returns shallow
// references — callers that need deep clones (snapSong) clone downstream.
export function composeLiveActiveScene(state: SequencerState): (Scene | null)[] {
  const { composition } = state;
  if (composition.activeScene === null) return composition.scenes;
  const scenes = composition.scenes.slice();
  const stored = scenes[composition.activeScene];
  scenes[composition.activeScene] = {
    ...(stored?.name !== undefined ? { name: stored.name } : {}),
    tracks: state.tracks,
    banks: banksWithLiveActiveBank(state),
    activeBank: state.activeBank,
    macros: {
      density: state.density,
      chaos: state.chaos,
      motion: state.motion,
      drift: state.drift,
      tension: state.tension,
      voicing: state.voicing,
    },
    // Ghost on/off is the session's, not the scene's.
    sceneGraph: { ...state.sceneGraph, enabled: stored?.sceneGraph.enabled ?? false },
  };
  return scenes;
}

// Atomic song swap. Replaces the entire piece: tracks, banks, scenes,
// macros, sceneGraph, bpm, root, scale, LFOs, effects and master. nativeMix +
// midiOutDeviceId stay global (rig-level identity). Used by the
// performance layer's loadSong + commitPendingSong.
function applySong(
  set: (
    partial:
      | Partial<SequencerState>
      | ((state: SequencerState) => Partial<SequencerState>)
  ) => void,
  i: number,
  song: Song,
  atGlobalStep: number,
  // Send every patch, even to a synth already sent it. While playing, only the
  // ones that change: the last song may still be ringing there.
  allPatches = !useSequencerStore.getState().playing,
): void {
  // Units first: the swap below makes subscribers take the song's saved baseline.
  const fx = song.fx;
  if (fx) songUnits.open(fx);
  set((state) => {
    const next: Partial<SequencerState> = {
    // The working state becomes this performance slot's song — carry its
    // title, and unbind any .seq file the previous working state came from
    // (Cmd+S must not overwrite song A's file with song B's state).
    songTitle: song.name ?? null,
    docPath: null,
    docDirty: false,
    tracks: withInputArm(state.tracks, song.tracks.map(cloneTrack)),
    banks: song.banks.map((b) =>
      b
        ? { ...b, tracks: b.tracks.map(cloneTrack), macros: { ...b.macros } }
        : null,
    ),
    activeBank: song.activeBank,
    pendingBank: null,
    density: song.macros.density,
    chaos: song.macros.chaos,
    motion: song.macros.motion,
    drift: song.macros.drift,
    tension: song.macros.tension,
    voicing: song.macros.voicing ?? 0,
    // Ghost enabled is session-level, not per-song — preserve the user's
    // current on/off choice across song loads.
    sceneGraph: { ...song.sceneGraph, enabled: state.sceneGraph.enabled },
    sceneStartStep: atGlobalStep,
    ghostCompositionStartStep: atGlobalStep,
    freeze: false,
    bpm: song.bpm,
    rootNote: song.rootNote,
    scale: song.scale,
    lfos: song.lfos.map((l) => ({ ...l, destinations: l.destinations.map((d) => ({ ...d })) })),
    composition: {
      scenes: song.scenes.map((sc) =>
        sc
          ? {
              ...sc,
              tracks: sc.tracks.map(cloneTrack),
              banks: sc.banks.map((b) =>
                b
                  ? { ...b, tracks: b.tracks.map(cloneTrack), macros: { ...b.macros } }
                  : null,
              ),
              macros: { ...sc.macros },
              sceneGraph: { ...sc.sceneGraph },
            }
          : null,
      ),
      activeScene: song.activeScene,
      pendingScene: null,
      endsAfterLast: song.endsAfterLast,
    },
    // The arrangement belongs to the song — swap it with the rest of the
    // piece (cursor reset; `active` stays as authored so a song saved in
    // song mode resumes in song mode). Songs snapped before the field
    // existed load with an empty arrangement.
    arrangement: song.arrangement
      ? {
          ...song.arrangement,
          rows: song.arrangement.rows.map((r) => ({ ...r, mutes: [...r.mutes] })),
          cursor: 0,
          displayCursor: 0,
          // Row 0 starts at the swap step. With 0 here a LIVE swap (globalStep
          // large) read a huge elapsed on the first tick and skipped row 0 —
          // or, for a one-row song, ended it instantly (BROADCAST 2026-09-08:
          // ns_2306 lasted 2 s). Stopped loads pass globalStep 0, unchanged.
          cursorStartStep: atGlobalStep,
          pendingEnd: false,
        }
      : { ...DEFAULT_ARRANGEMENT, rows: [] },
    arrangementRange: null,
    ...(fx ? pickKeys(fx as unknown as SequencerState, WRITTEN_FX_KEYS) : {}),
    songSwaps: state.songSwaps + 1,
    performance: {
      ...state.performance,
      activeSong: i,
      pendingSong: null,
      tailOutBarsRemaining: 0,
    },
    };
    // In the same step: while performing, a save (and that baseline) is the
    // written song, which has to be this one already.
    return { ...next, ...recaptureWritten({ ...state, ...next }, !fx) };
  });
  // The commit runs a scheduling horizon (~250 ms) ahead of the song's first
  // note, so the synths have that long to load.
  sendSongPatches(useSequencerStore.getState(), allPatches);
  clearOverlay();
  unfreezeLFOs();
  resetPadDrift();
  resetBranchWalk();
  resetStepAccumulators();
  // Re-seed chord context against the new song's root + scale so root/
  // chord-tone followers latch onto the new key immediately rather than
  // carrying the prior song's harmony until the chord master plays its
  // next step.
  resetChordContext(song.rootNote, song.scale);
}
