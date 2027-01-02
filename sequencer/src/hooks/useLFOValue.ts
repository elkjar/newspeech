import { useEffect, useRef, useState } from 'react';
import { applyLFO, getFrozenLFOOutput, isLFOFrozen, lfoNow, lfoShapeValue, type LFO } from '../audio/lfo';
import { startDrawLoop } from '../components/drawLoop';

// Drives a value at up to ~30 Hz from a base + a list of routed LFOs. Mirrors what
// `modulated()` does in the audio dispatch, but in a React-rendering form so
// UI surfaces (knobs, step grid, etc.) can show the live modulated value
// without the store having to push every frame.
export function useLFOValue(
  baseValue: number,
  routed: LFO[],
  rateMul: number = 1
): number {
  const baseRef = useRef(baseValue);
  baseRef.current = baseValue;
  const routedRef = useRef<LFO[]>(routed);
  routedRef.current = routed;
  const rateMulRef = useRef(rateMul);
  rateMulRef.current = rateMul;

  const [v, setV] = useState(baseValue);

  // Only run the RAF loop while at least one LFO is actually routed here.
  // Most instances (~56 knobs on screen) are unrouted, and a never-idle loop
  // per hook instance kept the main thread busy for nothing — with no routing
  // the value IS the base, returned directly below without any loop.
  const hasRouted = routed.length > 0;

  useEffect(() => {
    if (!hasRouted) return;
    let shown = NaN;
    const tick = () => {
      const list = routedRef.current;
      const b = baseRef.current;
      const rm = rateMulRef.current;
      let next: number;
      if (list.length === 0) {
        next = b;
      } else {
        const totalDepth = list.reduce((s, l) => s + l.depth, 0);
        if (totalDepth === 0) {
          next = b;
        } else {
          const frozen = isLFOFrozen();
          const t = lfoNow();
          let summed = 0;
          for (const l of list) {
            const o = frozen
              ? getFrozenLFOOutput(l.id)
              : lfoShapeValue(l.shape, l.rate * rm * t);
            summed += o * l.depth;
          }
          next = applyLFO(b, totalDepth, summed / totalDepth);
        }
      }
      // A move too small to see still costs the window a redraw.
      if (Math.abs(next - shown) < 0.003) return;
      shown = next;
      setV(next);
    };
    return startDrawLoop(tick);
  }, [hasRouted]);

  return hasRouted ? v : baseValue;
}
