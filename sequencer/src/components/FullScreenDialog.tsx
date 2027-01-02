import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { coverCanvases } from './drawLoop';

// Shared shell for the full-screen dialogs: an opaque page over the app with
// a title bar (title left, close right) and a body that fills the rest of the
// window. Esc closes. The body doesn't scroll; each dialog's columns do.

type FullScreenDialogProps = {
  title: string;
  // Extra title-bar content between the title and the close button.
  header?: ReactNode;
  onClose: () => void;
  children: ReactNode;
};

export function FullScreenDialog({ title, header, onClose, children }: FullScreenDialogProps) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => coverCanvases(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // A confirm or form opened on top of this one (portaled to <body> after
      // it) takes its own Esc.
      const dialogs = document.querySelectorAll('[role="dialog"]');
      if (dialogs[dialogs.length - 1] !== ref.current) return;
      // preventDefault keeps Esc from also taking a full-screen macOS window
      // out of full screen.
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return createPortal(
    <div
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-50 flex flex-col bg-[#050505] text-white/90 text-xs uppercase tracking-widest"
    >
      <div className="shrink-0 flex items-center gap-8 px-8 h-[64px] border-b border-white/15">
        <div className="shrink-0 text-white text-sm">{title}</div>
        <div className="flex-1 min-w-0">{header}</div>
        <button
          type="button"
          onClick={onClose}
          title="close (esc)"
          className="shrink-0 px-3 py-1 text-[11px] uppercase tracking-widest border border-white text-white hover:bg-white/10 transition-colors"
        >
          close
        </button>
      </div>
      <div className="flex-1 min-h-0">{children}</div>
    </div>,
    document.body,
  );
}

// Body layout most of them use: what you work on fills the left, its settings
// and actions sit in a fixed column on the right. `main` lays out its own
// scrolling.
export function DialogColumns({ main, side }: { main: ReactNode; side: ReactNode }) {
  return (
    <div className="h-full grid grid-cols-[minmax(0,1fr)_280px] min-[1280px]:grid-cols-[minmax(0,1fr)_360px]">
      <div className="min-h-0 flex flex-col px-8 py-6">{main}</div>
      <div className="min-h-0 overflow-y-auto border-l border-white/15 px-6 min-[1280px]:px-8 py-6 flex flex-col gap-10">
        {side}
      </div>
    </div>
  );
}

export function DialogSection({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <div className="text-white/55 mb-2 text-[11px]">{label}</div>
      {children}
    </div>
  );
}

export function DialogNote({ children }: { children: ReactNode }) {
  return (
    <div className="text-white/55 text-[11px] normal-case tracking-normal mt-2">{children}</div>
  );
}

// Gesture → what it does, for surfaces driven by modifier clicks and drags.
export function DialogKeys({ keys }: { keys: [string, string][] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[11px] normal-case tracking-normal text-white/55">
      {keys.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-white/80">{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function actionClass(enabled = true): string {
  return [
    'px-3 py-1 text-[11px] uppercase tracking-widest border transition-colors',
    enabled
      ? 'border-white/15 text-white/80 hover:border-white hover:text-white'
      : 'border-white/5 text-white/25 cursor-not-allowed',
  ].join(' ');
}

// On/off modifier: text only, filled or empty circle.
export function toggleClass(on: boolean): string {
  return `text-[11px] uppercase tracking-widest transition-colors hover:text-white ${on ? 'text-white' : 'text-white/55'}`;
}
