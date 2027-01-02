// VoicePickerDialog — voice/instrument picker for a track row.
// A panel over the middle of the app, every group in view: a column per category for melodic tracks,
// kits flowing down and across for drum tracks. A click assigns.
//
// Source kinds it produces (forwarded to setTrackSource via onPick):
//   - { kind: 'empty' }       — clear the row
//   - { kind: 'voice', id }   — internal sample/synth voice from the registry
//   - { kind: 'instrument', id } — user-defined MIDI instrument
// Plus a `+ new instrument` row per role that opens NewInstrumentDialog
// via the onNewInstrument callback (parent owns that dialog lifecycle).

import { useEffect, useMemo, useRef, useState } from 'react';
import type { TrackSection } from '../state/store';
import type { Instrument, InstrumentRole, TrackSource } from '../instruments/library';
import { INSTRUMENTS } from '../instruments/library';
import { useUserInstrumentsStore } from '../instruments/userInstrumentsStore';
import { useRegistryKits } from '../instruments/useRegistryKits';
import { useRegistryVoices } from '../instruments/useRegistryVoices';
import type { VoiceDef } from '../audio/voices';
import { namespacePrefix, type RegisteredKit } from '../instruments/manifestRegistry';
import { FullScreenDialog, actionClass } from './FullScreenDialog';

interface PickerItem {
  key: string;                  // unique within the dialog
  kind: 'voice' | 'instrument' | 'new-instrument';
  id: string;                   // voice id, instrument id, or '<role>' for new-instrument
  label: string;
  // Source pack hint shown as secondary text on the row (e.g. "user/cassette-pack").
  hint?: string;
}

interface PickerGroup {
  key: string;
  label: string;
  items: PickerItem[];
}

function kitDisplayName(kit: RegisteredKit): string {
  // Strip "user/" or "drums/"/"instruments/"/"pads/" prefix for display.
  const trimmed = kit.kitPath.startsWith('user/')
    ? kit.kitPath.slice('user/'.length)
    : kit.kitPath;
  const slash = trimmed.indexOf('/');
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

function kitParentFolder(kit: RegisteredKit): string {
  const trimmed = kit.kitPath.startsWith('user/')
    ? kit.kitPath.slice('user/'.length)
    : kit.kitPath;
  const slash = trimmed.indexOf('/');
  return slash >= 0 ? trimmed.slice(0, slash) : trimmed;
}

// Kits without authored labels show their voice id, "user-<type>-<kit>-<voice>".
// The group heading or column already says the rest, so drum kits show just the
// voice, and melodic ones the kit, plus the voice when it's named differently.
function pickerLabel(kit: RegisteredKit, voiceId: string, label: string): string {
  const prefix = `${namespacePrefix(kit.kitPath)}-`;
  if (label !== voiceId || !voiceId.startsWith(prefix)) return label;
  const voice = voiceId.slice(prefix.length);
  if (kit.category === 'drum') return voice;
  const name = kitDisplayName(kit);
  return namespacePrefix(name) === voice ? name : `${name} ${voice}`;
}

// The four melodic-section categories shown in the picker, in display
// order. Drum-section rows ignore these and show a single drums group.
const MELODIC_CATEGORIES = ['instruments', 'pads', 'bass', 'textures'] as const;
type MelodicCategory = (typeof MELODIC_CATEGORIES)[number];

// Maps MIDI instrument roles to picker categories. drum-role lives in the
// drum section's group and never appears here.
const ROLE_TO_CATEGORY: Record<InstrumentRole, MelodicCategory | 'drum'> = {
  lead: 'instruments',
  bass: 'bass',
  pad: 'pads',
  texture: 'textures',
  drum: 'drum',
};

// Determines which picker categories a sample voice belongs to. A voice
// usually lands in one category, but `pickerCategories` in the manifest
// can multi-list (e.g. mini-moog appears under both instruments and bass).
//   * Drum-folder voices: always single 'drum'.
//   * Manifest pickerCategories override: explicit list wins over inference.
//   * Flat (rootless) voices: forced into 'textures' (pitchless one-shots).
//   * Otherwise: folder name → category, defaulting to 'instruments'.
function voiceCategoriesForKit(
  kit: RegisteredKit,
  voiceId: string,
): MelodicCategory[] | 'drum' {
  const voice = kit.manifest.voices[voiceId];
  const folder = kitParentFolder(kit);
  if (folder === 'drums') return 'drum';
  if (voice?.pickerCategories && voice.pickerCategories.length > 0) {
    const valid = voice.pickerCategories.filter(
      (c): c is MelodicCategory => (MELODIC_CATEGORIES as readonly string[]).includes(c),
    );
    if (valid.length > 0) return valid;
  }
  if (voice && !voice.roots && voice.files && voice.files.length > 0) {
    return ['textures'];
  }
  if (folder === 'pads' || folder === 'bass' || folder === 'textures') {
    return [folder as MelodicCategory];
  }
  return ['instruments'];
}

function buildGroups(
  section: TrackSection,
  voices: VoiceDef[],
  kits: readonly RegisteredKit[],
  userInstruments: Record<string, Instrument>,
): PickerGroup[] {
  const isDrum = section === 'drum';
  const voiceById = new Map<string, VoiceDef>();
  for (const v of voices) voiceById.set(v.id, v);
  const allInstruments: Instrument[] = [
    ...INSTRUMENTS,
    ...Object.values(userInstruments),
  ];

  const groups: PickerGroup[] = [];
  if (isDrum) {
    // Drum section: one group per kit. The "kit first, then voice" workflow
    // lives entirely inside this section.
    const drumKits = kits
      .filter((k) => k.category === 'drum')
      .slice()
      .sort((a, b) => a.kitPath.localeCompare(b.kitPath));
    for (const kit of drumKits) {
      const items: PickerItem[] = [];
      for (const [voiceId, vm] of Object.entries(kit.manifest.voices)) {
        const def = voiceById.get(voiceId);
        const label = pickerLabel(kit, voiceId, def?.label ?? vm.label ?? voiceId);
        items.push({
          key: `voice:${voiceId}`,
          kind: 'voice',
          id: voiceId,
          label,
          hint: 'sample',
        });
      }
      items.sort((a, b) => a.label.localeCompare(b.label));
      if (items.length === 0) continue;
      groups.push({
        key: `drum-kit-${kit.kitPath}`,
        label: kitDisplayName(kit),
        items,
      });
    }
    // MIDI drum instruments combined into one group with `midi` tag.
    const drumInstrItems: PickerItem[] = allInstruments
      .filter((i) => i.role === 'drum')
      .map<PickerItem>((i) => ({
        key: `instrument:${i.id}`,
        kind: 'instrument',
        id: i.id,
        label: i.label,
        hint: 'midi',
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
    drumInstrItems.push({
      key: 'new-drum',
      kind: 'new-instrument',
      id: 'drum',
      label: '+ new instrument',
    });
    groups.push({
      key: 'midi-drum',
      label: 'midi instruments',
      items: drumInstrItems,
    });
    return groups;
  }

  // Melodic section: four flat category groups. Each combines sample
  // voices + MIDI instruments under the matching role, with a `sample` or
  // `midi` tag on each row so the kind stays legible without a separate
  // group level.
  const byCategory: Record<MelodicCategory, PickerItem[]> = {
    instruments: [],
    pads: [],
    bass: [],
    textures: [],
  };

  for (const kit of kits) {
    if (kit.category !== 'melodic') continue;
    for (const [voiceId, vm] of Object.entries(kit.manifest.voices)) {
      const cats = voiceCategoriesForKit(kit, voiceId);
      if (cats === 'drum') continue;
      const def = voiceById.get(voiceId);
      const label = pickerLabel(kit, voiceId, def?.label ?? vm.label ?? voiceId);
      for (const cat of cats) {
        byCategory[cat].push({
          // Include cat in the key so a voice appearing in multiple
          // categories doesn't collide on React's key uniqueness check.
          key: `voice:${cat}:${kit.kitPath}:${voiceId}`,
          kind: 'voice',
          id: voiceId,
          label,
          hint: 'sample',
        });
      }
    }
  }

  for (const inst of allInstruments) {
    const cat = ROLE_TO_CATEGORY[inst.role];
    if (cat === 'drum') continue;
    byCategory[cat].push({
      key: `instrument:${inst.id}`,
      kind: 'instrument',
      id: inst.id,
      label: inst.label,
      hint: 'midi',
    });
  }

  for (const cat of MELODIC_CATEGORIES) {
    const items = byCategory[cat].slice().sort((a, b) => a.label.localeCompare(b.label));
    // Append a "+ new instrument" anchor under the matching MIDI role so
    // the user can keep authoring MIDI instruments without leaving the
    // picker. The role maps back from the category via ROLE_TO_CATEGORY's
    // inverse (only invertable for lead/bass/pad — textures has no MIDI
    // counterpart so we skip the new-instrument anchor there).
    const newInstrumentRole: InstrumentRole | null =
      cat === 'instruments' ? 'lead' : cat === 'bass' ? 'bass' : cat === 'pads' ? 'pad' : null;
    if (newInstrumentRole) {
      items.push({
        key: `new-${newInstrumentRole}`,
        kind: 'new-instrument',
        id: newInstrumentRole,
        label: '+ new midi instrument',
      });
    }
    if (items.length === 0) continue;
    groups.push({
      key: `cat-${cat}`,
      label: cat,
      items,
    });
  }

  return groups;
}

function matchesSearch(item: PickerItem, group: PickerGroup, q: string): boolean {
  if (!q) return true;
  const hay = `${item.label} ${item.id} ${group.label} ${item.hint ?? ''}`.toLowerCase();
  return hay.includes(q);
}

function isSourceItem(source: TrackSource, item: PickerItem): boolean {
  if (item.kind === 'voice') return source.kind === 'voice' && source.id === item.id;
  if (item.kind === 'instrument') return source.kind === 'instrument' && source.id === item.id;
  return false;
}

export function VoicePickerDialog({
  open,
  section,
  source,
  onPick,
  onNewInstrument,
  onCancel,
}: {
  open: boolean;
  section: TrackSection;
  source: TrackSource;
  onPick: (next: TrackSource) => void;
  onNewInstrument: (role: InstrumentRole) => void;
  onCancel: () => void;
}) {
  const voices = useRegistryVoices();
  const kits = useRegistryKits();
  const userInstruments = useUserInstrumentsStore((s) => s.userInstruments);

  const groups = useMemo(
    () => buildGroups(section, voices, kits, userInstruments),
    [section, voices, kits, userInstruments],
  );

  const [search, setSearch] = useState('');
  const currentRef = useRef<HTMLButtonElement>(null);

  // Each open starts unfiltered with the assigned source in view.
  useEffect(() => {
    if (!open) return;
    setSearch('');
    currentRef.current?.scrollIntoView({ block: 'nearest' });
  }, [open]);

  if (!open) return null;

  const q = search.trim().toLowerCase();
  // Click immediately commits — no separate assign step. Single-click model
  // matches user intent ("pick this voice now"); cancel paths remain via Esc
  // or the close button.
  const handleItemClick = (item: PickerItem) => {
    if (item.kind === 'new-instrument') {
      onNewInstrument(item.id as InstrumentRole);
      return;
    }
    if (item.kind === 'voice') {
      onPick({ kind: 'voice', id: item.id });
      return;
    }
    if (item.kind === 'instrument') {
      onPick({ kind: 'instrument', id: item.id });
      return;
    }
  };

  const visibleGroups = groups
    .map((g) => ({ ...g, items: g.items.filter((it) => matchesSearch(it, g, q)) }))
    .filter((g) => g.items.length > 0);

  const renderItem = (item: PickerItem) => {
    const isCurrent = isSourceItem(source, item);
    return (
      <button
        key={item.key}
        ref={isCurrent ? currentRef : undefined}
        type="button"
        onClick={() => handleItemClick(item)}
        title={item.label}
        className={[
          'flex items-center justify-between w-full px-2 py-1 text-[12px] text-left transition-colors',
          isCurrent
            ? 'bg-white text-ink'
            : item.kind === 'new-instrument'
              ? 'text-white/50 hover:text-white hover:bg-white/[0.06]'
              : 'text-white/85 hover:text-white hover:bg-white/[0.06]',
        ].join(' ')}
      >
        <span className="truncate">{item.label}</span>
        {item.hint && (
          <span
            className={`shrink-0 ml-3 text-[10px] ${isCurrent ? 'text-ink/60' : 'text-white/35'}`}
          >
            {item.hint}
          </span>
        )}
      </button>
    );
  };
  const groupHead = (group: PickerGroup) => (
    <div className="flex items-center gap-2 px-2 pb-2 text-[11px] uppercase tracking-widest text-white/55">
      <span className="truncate">{group.label}</span>
      <span className="text-white/25 tabular-nums">
        {group.items.filter((it) => it.kind !== 'new-instrument').length}
      </span>
    </div>
  );

  return (
    <FullScreenDialog
      title={section === 'drum' ? 'pick drum source' : 'choose instrument'}
      onClose={onCancel}
      inset
      header={
        <div className="flex items-center gap-3">
          <input
            autoFocus
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="search…"
            className="w-full max-w-[420px] bg-transparent border border-white/15 px-3 h-[36px] text-[13px] normal-case tracking-normal text-white placeholder:text-white/30 focus:outline-none focus:border-white"
          />
          <button
            type="button"
            onClick={() => onPick({ kind: 'empty' })}
            disabled={source.kind === 'empty'}
            title="leave this track without a sound"
            className={`shrink-0 ${actionClass(source.kind !== 'empty')}`}
          >
            clear track
          </button>
        </div>
      }
    >
      {visibleGroups.length === 0 ? (
        <div className="px-8 py-6 text-white/55 text-[12px] normal-case tracking-normal">
          no matches
        </div>
      ) : section === 'drum' ? (
        <div className="h-full overflow-y-auto px-6 py-6 normal-case tracking-normal">
          <div className="columns-[220px] gap-x-8">
            {visibleGroups.map((group) => (
              <div key={group.key} className="break-inside-avoid pb-8">
                {groupHead(group)}
                {group.items.map(renderItem)}
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="h-full grid grid-flow-col auto-cols-fr divide-x divide-white/15 normal-case tracking-normal">
          {visibleGroups.map((group) => (
            <div key={group.key} className="min-h-0 min-w-0 flex flex-col px-6 pt-6">
              {groupHead(group)}
              <div className="flex-1 min-h-0 overflow-y-auto pb-6">{group.items.map(renderItem)}</div>
            </div>
          ))}
        </div>
      )}
    </FullScreenDialog>
  );
}
