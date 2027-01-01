// Puts the synths on a song's patches when the song goes live.
import type { Track } from '../state/store';
import { getMIDIOutputs, patchSent, resolveDeviceId, sendPatchSelect } from './midiOut';

// Every instrument track with a bank or program. `all` sends each one, as on
// opening a song or a set, when what the synth is on is unknown. Without it, a
// channel already sent this patch is left alone: while a set plays, the last
// song may still be ringing there, and a patch change can cut it.
//
// A track whose port isn't connected is skipped, not sent to the default output
// as its notes are: that would change the patch on some other synth.
export function sendSongPatches(
  { tracks, midiOutDeviceId }: { tracks: Track[]; midiOutDeviceId: string | null },
  all: boolean,
): void {
  const done = new Set<string>();
  for (const t of tracks) {
    if (t.source.kind !== 'instrument') continue;
    const { channel, portName, program, bankMSB, bankLSB } = t.midi;
    if (program === null && bankMSB === null && bankLSB === null) continue;
    const id = portName ? resolveDeviceId(portName, null) : midiOutDeviceId;
    if (!id || !getMIDIOutputs().some((o) => o.id === id)) continue;
    const key = [id, channel, bankMSB, bankLSB, program].join();
    if (done.has(key)) continue;
    done.add(key);
    if (all || !patchSent(id, channel, bankMSB, bankLSB, program)) {
      sendPatchSelect(id, channel, bankMSB, bankLSB, program);
    }
  }
}
