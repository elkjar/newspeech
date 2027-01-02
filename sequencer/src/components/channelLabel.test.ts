import { expect, it } from 'vitest';
import { channelLabel, pairLabel } from './channelLabel';

it('names a pair once, and falls back to the numbers', () => {
  const names = ['MON L', 'MON R', 'VIRTUAL 1', 'VIRTUAL 2', 'Main', 'Cue', '', 'x'];
  expect(pairLabel(names, 0)).toBe('1-2 · MON L / R');
  expect(pairLabel(names, 2)).toBe('3-4 · VIRTUAL 1 / 2');
  expect(pairLabel(names, 4)).toBe('5-6 · Main / Cue');
  expect(pairLabel(names, 6)).toBe('7-8');
  expect(pairLabel([], 0)).toBe('1-2');
  expect(channelLabel(names, 2)).toBe('3 · VIRTUAL 1');
  expect(channelLabel(names, 6)).toBe('7');
});
