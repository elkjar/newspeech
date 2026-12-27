import { useEffect, useRef } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useSequencerStore } from '../state/store';

// Output level, after the master section: exactly what goes to the interface.
// Left over right, −48 to +6 dB, a tick at 0. The number is the highest peak
// since play was pressed; past 0 dB it reads "clip" and stays until the next
// play or a click. The engine hands over the maximum of every block since the
// last event (`audio:meter`), so a one-sample over still shows.
// Drawn through refs: 30 updates a second shouldn't re-render the header.
const LO = -48;
const HI = 6;
const FALL_DB_PER_SEC = 24;
const toDb = (v: number) => (v > 0 ? 20 * Math.log10(v) : -Infinity);
const toPct = (db: number) => Math.max(0, Math.min(100, ((db - LO) / (HI - LO)) * 100));

export function OutputMeter() {
  const barL = useRef<HTMLSpanElement>(null);
  const barR = useRef<HTMLSpanElement>(null);
  const text = useRef<HTMLSpanElement>(null);
  const reset = useRef<() => void>(() => {});
  const masterOff = useSequencerStore((s) => s.liveMasterOff || s.master.bypass);

  useEffect(() => {
    if (!isTauri()) return;
    const shown = [-Infinity, -Infinity];
    let max = -Infinity;
    let at = performance.now();
    const write = () => {
      const el = text.current;
      if (!el) return;
      const over = max > 0;
      el.textContent = max < -99 ? '–' : over ? `clip +${max.toFixed(1)}` : max.toFixed(1);
      el.style.background = over ? 'white' : '';
      el.style.color = over ? 'black' : '';
    };
    reset.current = () => {
      max = -Infinity;
      write();
    };
    const unsub = useSequencerStore.subscribe((s, p) => {
      if (s.playing && !p.playing) reset.current();
    });
    let dead = false;
    let un: (() => void) | null = null;
    void listen<[number, number]>('audio:meter', (e) => {
      const now = performance.now();
      const fall = ((now - at) / 1000) * FALL_DB_PER_SEC;
      at = now;
      [barL.current, barR.current].forEach((bar, i) => {
        const db = toDb(e.payload[i]);
        shown[i] = Math.max(db, shown[i] - fall);
        if (bar) bar.style.width = `${toPct(shown[i])}%`;
        if (db > max) {
          max = db;
          write();
        }
      });
    }).then((fn) => {
      if (dead) fn();
      else un = fn;
    });
    return () => {
      dead = true;
      un?.();
      unsub();
    };
  }, []);

  if (!isTauri()) return null;
  return (
    <button
      type="button"
      onClick={() => reset.current()}
      title={`output level and highest peak since play, in dB. over 0 clips. click to reset${masterOff ? ' · the master section is off, so expect hotter levels' : ''}`}
      aria-label="output level"
      className="flex items-center gap-2 h-[20px] pl-1"
    >
      <span className="relative flex flex-col gap-[2px] w-[96px]">
        <span className="block h-[4px] bg-white/10"><span ref={barL} className="block h-full bg-white/70" style={{ width: 0 }} /></span>
        <span className="block h-[4px] bg-white/10"><span ref={barR} className="block h-full bg-white/70" style={{ width: 0 }} /></span>
        <span className="absolute -top-[2px] -bottom-[2px] w-px bg-white/60" style={{ left: `${toPct(0)}%` }} />
      </span>
      <span ref={text} className="px-1 min-w-[64px] text-left text-[10px] tracking-widest tabular-nums text-white/60">–</span>
      {masterOff && <span className="text-[10px] tracking-widest text-white/40">master off</span>}
    </button>
  );
}
