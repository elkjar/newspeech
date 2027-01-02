// Canvas redraws, kept down to what can be seen. Redrawing every frame costs the
// graphics chip the same whether or not the picture changed, and on an older
// Mac that is a real share of it. So: at most ~30 a second, none while a
// full-screen page covers the canvas, and with `changed` none until it says so.

const MIN_MS = 30;

let pages = 0;

// A full-screen page opened. Call the result when it closes.
export function coverCanvases(): () => void {
  pages++;
  let open = true;
  return () => {
    if (open) pages--;
    open = false;
  };
}

export function startDrawLoop(draw: () => void, changed?: () => boolean): () => void {
  let raf = 0;
  let last = -Infinity;
  const tick = (now: number) => {
    raf = requestAnimationFrame(tick);
    if (pages > 0 || now - last < MIN_MS) return;
    if (changed && !changed()) return;
    last = now;
    draw();
  };
  raf = requestAnimationFrame(tick);
  return () => cancelAnimationFrame(raf);
}

// True when any value differs from the last call's.
export function changeCheck(read: () => unknown[]): () => boolean {
  let prev: unknown[] | null = null;
  return () => {
    const next = read();
    const same = prev !== null && next.every((v, i) => Object.is(v, prev![i]));
    prev = next;
    return !same;
  };
}
