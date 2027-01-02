import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { changeCheck, coverCanvases, startDrawLoop } from './drawLoop';

let frame: ((t: number) => void) | null = null;
let now = 0;
beforeEach(() => {
  now = 0;
  frame = null;
  vi.stubGlobal('requestAnimationFrame', (fn: (t: number) => void) => ((frame = fn), 1));
  vi.stubGlobal('cancelAnimationFrame', () => (frame = null));
});
afterEach(() => vi.unstubAllGlobals());

const second = () => {
  for (let i = 0; i < 60; i++) frame?.((now += 1000 / 60));
};

it('draws at most about 30 times a second', () => {
  const draw = vi.fn();
  const stop = startDrawLoop(draw);
  second();
  expect(draw).toHaveBeenCalledTimes(30);
  stop();
  second();
  expect(draw).toHaveBeenCalledTimes(30);
});

it('draws only when something it shows changed', () => {
  const draw = vi.fn();
  let step = 0;
  startDrawLoop(draw, changeCheck(() => [step]));
  second();
  expect(draw).toHaveBeenCalledTimes(1);
  step = 1;
  second();
  expect(draw).toHaveBeenCalledTimes(2);
});

it('stops under a full-screen page, and catches up when it closes', () => {
  const draw = vi.fn();
  let step = 0;
  startDrawLoop(draw, changeCheck(() => [step]));
  second();
  const uncover = coverCanvases();
  step = 1;
  second();
  expect(draw).toHaveBeenCalledTimes(1);
  uncover();
  uncover();
  second();
  expect(draw).toHaveBeenCalledTimes(2);
});
