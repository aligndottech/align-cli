/**
 * A unified diff of one file, for showing a person what `align connect agents` is about to write.
 *
 * Deliberately small: no dependency, one hunk. A config file is mostly untouched, so the common head
 * and tail are trimmed first and only the changed middle is aligned line by line. When that middle is
 * too big to align cheaply (a file re-indented end to end), it is shown as all removed then all added.
 * That is blunt and still a correct account of the change, which is the property that matters here:
 * the diff a person approves must describe the bytes that land.
 */

const CONTEXT = 3;
/** Lines on each side of the change above which the line-by-line alignment is skipped (n x m cells). */
const ALIGN_CELL_LIMIT = 2_000_000;

type Op = { kind: ' ' | '-' | '+'; text: string };

function alignMiddle(a: string[], b: string[]): Op[] {
  if (a.length === 0) return b.map((text) => ({ kind: '+', text }));
  if (b.length === 0) return a.map((text) => ({ kind: '-', text }));
  if ((a.length + 1) * (b.length + 1) > ALIGN_CELL_LIMIT) {
    return [...a.map((text): Op => ({ kind: '-', text })), ...b.map((text): Op => ({ kind: '+', text }))];
  }
  // Longest common subsequence lengths, filled from the end so the walk below goes forward.
  const w = b.length + 1;
  const lcs = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * w + j] = a[i] === b[j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ kind: ' ', text: a[i]! });
      i++;
      j++;
    } else if (lcs[(i + 1) * w + j]! >= lcs[i * w + j + 1]!) {
      ops.push({ kind: '-', text: a[i++]! });
    } else {
      ops.push({ kind: '+', text: b[j++]! });
    }
  }
  while (i < a.length) ops.push({ kind: '-', text: a[i++]! });
  while (j < b.length) ops.push({ kind: '+', text: b[j++]! });
  return ops;
}

/** null when nothing changed. `before` null is a file that does not exist yet. */
export function unifiedDiff(file: string, before: string | null, after: string): string | null {
  if ((before ?? '') === after) return null;
  const a = before === null || before === '' ? [] : before.split('\n');
  const b = after === '' ? [] : after.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;

  const ctxBefore = a.slice(Math.max(0, head - CONTEXT), head);
  const ctxAfter = a.slice(a.length - tail, a.length - tail + Math.min(CONTEXT, tail));
  const ops: Op[] = [
    ...ctxBefore.map((text): Op => ({ kind: ' ', text })),
    ...alignMiddle(a.slice(head, a.length - tail), b.slice(head, b.length - tail)),
    ...ctxAfter.map((text): Op => ({ kind: ' ', text })),
  ];
  const oldCount = ops.filter((o) => o.kind !== '+').length;
  const newCount = ops.filter((o) => o.kind !== '-').length;
  // Unified diff counts from 1, and an empty side starts at 0.
  const oldStart = oldCount === 0 ? 0 : head - ctxBefore.length + 1;
  const newStart = newCount === 0 ? 0 : head - ctxBefore.length + 1;
  return [
    `--- ${before === null ? '/dev/null' : file}`,
    `+++ ${file}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
    ...ops.map((o) => `${o.kind}${o.text}`),
  ].join('\n');
}
