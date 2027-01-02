// Which controllers an external-MIDI row sends: one message per value that
// changed since the last call. `filterOnSynth` leaves the filter to the synth's
// own knobs; the filter is forgotten meanwhile, so turning it back on resends it.

const CC_FILTER_CUTOFF = 74;
const CC_FILTER_RESONANCE = 71;
const CC_VOLUME = 7;
const CC_PAN = 10;

// 0..127, already modulated.
export interface InstrumentCCValues {
  cutoff: number;
  res: number;
  gain: number;
  pan: number;
}

export type SentCC = Partial<InstrumentCCValues>;

export function instrumentCCs(
  now: InstrumentCCValues,
  last: SentCC | undefined,
  filterOnSynth: boolean
): { send: [cc: number, value: number][]; sent: SentCC } {
  const send: [number, number][] = [];
  if (!filterOnSynth) {
    if (last?.cutoff !== now.cutoff) send.push([CC_FILTER_CUTOFF, now.cutoff]);
    if (last?.res !== now.res) send.push([CC_FILTER_RESONANCE, now.res]);
  }
  if (last?.gain !== now.gain) send.push([CC_VOLUME, now.gain]);
  if (last?.pan !== now.pan) send.push([CC_PAN, now.pan]);
  return { send, sent: filterOnSynth ? { gain: now.gain, pan: now.pan } : now };
}
