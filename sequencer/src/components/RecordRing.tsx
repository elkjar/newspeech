import { useLayoutEffect, useRef } from 'react';
import { subscribeTrackActivity, trackRing } from '../audio/trackActivity';

// The record button's face: the ring is the track's level meter, the dot means
// armed. The level is written straight to the element, because it moves 30
// times a second and the whole track row would re-render with it.
export function RecordRing({ trackId, armed }: { trackId: string; armed: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let shown = '';
    const draw = () => {
      const level = trackRing(trackId);
      const color = level === null ? '' : `rgba(255,255,255,${level.toFixed(2)})`;
      if (color === shown) return;
      el.style.borderColor = color;
      shown = color;
    };
    draw();
    const stop = subscribeTrackActivity(draw);
    return () => {
      stop();
      el.style.borderColor = '';
    };
  }, [trackId]);
  return (
    <span
      ref={ref}
      className="w-[18px] h-[18px] rounded-full border-2 border-white/20 group-hover:border-white/40 flex items-center justify-center"
    >
      {armed && <span className="w-2 h-2 rounded-full bg-white" />}
    </span>
  );
}
