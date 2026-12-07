import { describe, it, expect, vi, beforeEach } from 'vitest';

// The follower's next-bar math, with the engine clock and the store stubbed.
let now = 0;
const state = {
  syncSource: 'external',
  midiClockInPort: 'TELEX MIDI',
  playing: false,
  clockFollowLaunchPending: false,
  setClockFollowLocked: vi.fn(),
  setClockFollowLaunchPending: (p: boolean) => {
    state.clockFollowLaunchPending = p;
  },
  setBpm: vi.fn(),
};
vi.mock('./engineClock', () => ({ engineNow: () => now }));
vi.mock('../state/store', () => ({ useSequencerStore: { getState: () => state } }));
vi.mock('./scheduler', () => ({ scheduler: { start: vi.fn() } }));
vi.mock('./transport', () => ({ prepareForPlay: vi.fn(async () => {}), stopPlaybackLocal: vi.fn() }));
vi.mock('./midiClock', () => ({ clockEngineStop: vi.fn(), clockTransportStart: vi.fn() }));

const cf = await import('./clockFollow');

// 120 BPM: a pulse every 1/48 s (20833 µs), a bar 2 s. Ticks every 6 pulses, as Rust sends them.
const PULSE_US = 1_000_000 / 48;
function feed(fromPulse: number, toPulse: number, startAt: number | null) {
  for (let p = fromPulse; p <= toPulse; p += 6) {
    now = (p * PULSE_US) / 1e6;
    cf.feedClockTick(p, Math.round(p * PULSE_US), startAt === null ? null : p - startAt);
  }
}

describe('nextBarTime', () => {
  beforeEach(() => {
    cf.resetTracker();
    now = 0;
  });

  it('is null with no Start seen', () => {
    feed(0, 120, null);
    expect(cf.isClockLocked()).toBe(true);
    expect(cf.nextBarTime()).toBeNull();
  });

  it('places the next downbeat from the Start', () => {
    // Start before pulse 0; at pulse 120 (1.25 bars in) the next downbeat is pulse index 192, at 4 s.
    feed(0, 120, 0);
    const t = cf.nextBarTime()!;
    // The pulse at index k arrives at k/48 s after the first (index 0) at 1/48 s... the tick reports n pulses so far.
    expect(t).toBeCloseTo((192 + 1) / 48, 2);
  });

  it('skips to the bar after when the next is too close', () => {
    feed(0, 186, 0);  // 6 pulses (0.125 s) before the downbeat at index 192
    expect(cf.nextBarTime(0.06)).toBeCloseTo((192 + 1) / 48, 2);
    expect(cf.nextBarTime(0.2)).toBeCloseTo((288 + 1) / 48, 2);
  });

  it('counts from the latest Start', () => {
    feed(0, 60, 0);
    feed(66, 150, 66);  // a second Start just before pulse 66: the bar restarts there
    expect(cf.nextBarTime()).toBeCloseTo((66 + 96 + 1) / 48, 2);
  });
});

describe('followPlayToggle', () => {
  beforeEach(() => {
    cf.resetTracker();
    now = 0;
    state.playing = false;
  });

  it('does nothing with no clock', () => {
    cf.followPlayToggle();
    expect(state.clockFollowLaunchPending).toBe(false);
  });

  it('waits for the bar, and a second press cancels', () => {
    feed(0, 120, 0);
    cf.followPlayToggle();
    expect(state.clockFollowLaunchPending).toBe(true);
    cf.followPlayToggle();
    expect(state.clockFollowLaunchPending).toBe(false);
  });
});
