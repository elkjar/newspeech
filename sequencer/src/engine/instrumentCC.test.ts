import { describe, it, expect } from 'vitest';
import { instrumentCCs } from './instrumentCC';

const v = { cutoff: 89, res: 0, gain: 121, pan: 38 };

describe('instrumentCCs', () => {
  it('sends everything once, then only what changed', () => {
    const a = instrumentCCs(v, undefined, false);
    expect(a.send).toEqual([[74, 89], [71, 0], [7, 121], [10, 38]]);
    expect(instrumentCCs(v, a.sent, false).send).toEqual([]);
    expect(instrumentCCs({ ...v, cutoff: 90 }, a.sent, false).send).toEqual([[74, 90]]);
  });
  it('never sends the filter when it is set on the synth; volume and pan still go', () => {
    const a = instrumentCCs(v, undefined, true);
    expect(a.send).toEqual([[7, 121], [10, 38]]);
    expect(instrumentCCs({ ...v, cutoff: 20, res: 50, pan: 40 }, a.sent, true).send).toEqual([[10, 40]]);
  });
  it('sends the filter again when it goes back to Sequence', () => {
    const on = instrumentCCs(v, instrumentCCs(v, undefined, false).sent, true);
    expect(on.send).toEqual([]);
    expect(instrumentCCs(v, on.sent, false).send).toEqual([[74, 89], [71, 0]]);
  });
});
