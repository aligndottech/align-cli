/**
 * JS/TS source with the contents of strings, template literals, regex literals and comments blanked, so a line
 * inside one of them is not read as code. Line breaks stay. A scanner, not a parser: it returns null when the
 * text ends inside a comment or a template literal, because then nothing after that point can be told apart.
 */
const REGEX_MAY_START = /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\b(?:return|typeof|case|in|of|delete|void|throw|new|else))\s*$/;

export function maskNonCode(text: string): string | null {
  const out = text.split('');
  const blank = (from: number, to: number): void => {
    for (let i = from; i < to; i++) if (out[i] !== '\n') out[i] = ' ';
  };
  // One entry per open template literal: how many braces are open inside its current `${ }`.
  const braces: number[] = [];
  let i = 0;
  /** Reads template text from `i`. True when it closed or opened a `${`, false when the text ran out. */
  const template = (): boolean => {
    const from = i;
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i] === '`') { blank(from, i); i++; return true; }
      if (text[i] === '$' && text[i + 1] === '{') { blank(from, i); i += 2; braces.push(0); return true; }
      i++;
    }
    return false;
  };
  /** The end of a one-line token opened at `i` and closed by `close`, or -1 when the line ends first. */
  const closedOnLine = (close: string): number => {
    let inClass = false;
    for (let j = i + 1; j < text.length && text[j] !== '\n'; j++) {
      if (text[j] === '\\') { j++; continue; }
      if (close === '/' && text[j] === '[') inClass = true;
      else if (close === '/' && text[j] === ']') inClass = false;
      else if (text[j] === close && !inClass) return j;
    }
    return -1;
  };
  while (i < text.length) {
    const c = text[i]!;
    if (c === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      const line = text[i + 1] === '/';
      const end = text.indexOf(line ? '\n' : '*/', i + 2);
      if (end < 0 && !line) return null;
      const stop = end < 0 ? text.length : end + (line ? 0 : 2);
      blank(i, stop);
      i = stop;
    } else if (c === "'" || c === '"' || (c === '/' && REGEX_MAY_START.test(text.slice(text.lastIndexOf('\n', i) + 1, i)))) {
      const end = closedOnLine(c);
      if (end < 0) { i++; continue; }
      blank(i + 1, end);
      i = end + 1;
    } else if (c === '`') {
      i++;
      if (!template()) return null;
    } else if (c === '{' && braces.length) {
      braces[braces.length - 1]!++;
      i++;
    } else if (c === '}' && braces.length) {
      i++;
      if (braces[braces.length - 1]! > 0) braces[braces.length - 1]!--;
      else {
        braces.pop();
        if (!template()) return null;
      }
    } else i++;
  }
  return braces.length ? null : out.join('');
}
