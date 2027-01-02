// Output channels as the menus list them: the number, then the interface's own
// name for it when it has one ("11-12 · VIRTUAL 1 / 2").
export function channelLabel(names: string[], i: number): string {
  return names[i] ? `${i + 1} · ${names[i]}` : `${i + 1}`;
}

export function pairLabel(names: string[], i: number): string {
  const number = `${i + 1}-${i + 2}`;
  const [a, b] = [names[i], names[i + 1]];
  if (!a || !b) return number;
  // "VIRTUAL 1" + "VIRTUAL 2" share all but the last word.
  const cut = a.lastIndexOf(' ') + 1;
  const short = cut > 0 && b.startsWith(a.slice(0, cut)) ? b.slice(cut) : b;
  return `${number} · ${a} / ${short}`;
}
