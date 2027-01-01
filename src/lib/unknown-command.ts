/** What to say when the first word is not a command: the one that was probably meant. */

/** Removed commands whose job the bare command does now. */
const WIZARD_WORDS = new Set(['setup', 'init']);

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length]!;
}

export function unknownCommandMessage(typed: string, names: readonly string[]): string {
  const not = `align ${typed} is not a command.`;
  if (WIZARD_WORDS.has(typed)) return `${not} The setup wizard is the bare command now: run align.`;
  // At most two edits, and fewer for a short word: two edits turn any 3-letter word into another.
  const limit = Math.min(2, Math.floor(typed.length / 2));
  let best: { name: string; distance: number } | undefined;
  for (const name of names) {
    const distance = editDistance(typed, name);
    if (distance <= limit && (!best || distance < best.distance)) best = { name, distance };
  }
  return best ? `${not} Did you mean align ${best.name}?` : `${not} Run align --help to see the commands.`;
}
