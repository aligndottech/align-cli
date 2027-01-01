/** Small pieces of wording for what a person reads in the terminal. Never for stored values or ids. */

/** "1 decision", "2 decisions". */
export function countOf(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

const NO_REMOTE_BLOB = /^git:\/\/blob\/(?:local-[0-9a-f]+\/)?(.+)$/;
const NO_REMOTE_COMMIT = /^git:\/\/commit\/([0-9a-f]{7})[0-9a-f]*$/;

/**
 * A source as a person reads it. A repo with no remote has internal git:// ids for its
 * sources: show the file path or the short commit instead. Web links are returned whole.
 */
export function sourceLabel(url: string): string {
  const commit = NO_REMOTE_COMMIT.exec(url);
  if (commit) return `commit ${commit[1]}`;
  const blob = NO_REMOTE_BLOB.exec(url)?.[1];
  if (blob === undefined) return url;
  // `<branch>/<path>`, and a branch may hold slashes. Drop the branch only when it is one
  // of the usual default names, so the path shown is never a wrong one.
  return blob.replace(/^(?:main|master|trunk|develop)\//, '');
}

/** Fit `value` into `max` columns, cutting the front: paths and URLs differ at the end. */
export function keepEnd(value: string, max: number): string {
  return value.length <= max ? value : `…${value.slice(1 - max)}`;
}

/**
 * A line for stderr that may land while a spinner is drawing. On a terminal it clears the
 * spinner's line first, so the note is not glued to "Importing 0/1 batch..."; the spinner
 * redraws on its next frame.
 */
export function noticeLine(message: string, isTTY: boolean): string {
  return `${isTTY ? '\r\x1b[K' : ''}${message}\n`;
}
