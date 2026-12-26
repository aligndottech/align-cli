/**
 * What of a diff is read. Lockfiles, generated, vendored and fixture files are left out; the rest is cut into
 * pieces that each fit one question, so a large change is judged whole. A file is unreadable only when it is
 * binary or holds a line longer than a piece. Pure.
 */

const LOCKFILE = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|uv\.lock|poetry\.lock|Pipfile\.lock|Cargo\.lock|Gemfile\.lock|composer\.lock|go\.sum)$/;
const SKIPPED_DIR = /(^|\/)(node_modules|vendor|third_party|dist|__snapshots__|__fixtures__|fixtures)\//;
const GENERATED = /(\.snap|\.min\.(js|css)|\.map|\.lock|_pb2(_grpc)?\.py|\.pb\.go|\.(png|jpe?g|gif|webp|ico|woff2?|ttf|pdf))$|\.generated\./i;

export const skippedFile = (path: string): boolean => LOCKFILE.test(path) || SKIPPED_DIR.test(path) || GENERATED.test(path);

const MANIFEST = /(^|\/)(package\.json|pyproject\.toml|requirements[\w.-]*\.txt|go\.mod|Cargo\.toml|Gemfile|Dockerfile[\w.-]*|docker-compose[\w.-]*\.ya?ml)$|(^|\/)\.github\/(dependabot\.ya?ml|workflows\/[^/]+\.ya?ml|actions\/.+\/action\.ya?ml)$/;
/** A dependency scope, or a bump from one version to another: "bump the pool size" is a change, not a dependency. */
const BUMP_TITLE = /^(chore|build|fix)\(deps[^)]*\)!?:|\bbump .+ from v?\d\S* to v?\d/i;

export const isDependencyBump = (title: string, paths: readonly string[]): boolean =>
  BUMP_TITLE.test(title) && paths.every((p) => MANIFEST.test(p) || LOCKFILE.test(p));

export interface DiffPieces {
  pieces: string[];
  skipped: string[];
  unreadable: string[];
}

interface FileDiff {
  path: string;
  header: string[];
  hunks: string[][];
  binary: boolean;
}

function filesOf(diff: string): FileDiff[] {
  const files: FileDiff[] = [];
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const path = /^diff --git "?a\/.+?"? "?b\/(.+?)"?$/.exec(line)?.[1] ?? line.slice(11);
      files.push({ path, header: [line], hunks: [], binary: false });
      continue;
    }
    const file = files[files.length - 1];
    if (!file) continue;
    if (line.startsWith('@@')) file.hunks.push([line]);
    else if (file.hunks.length) { if (line) file.hunks[file.hunks.length - 1]!.push(line); }
    else if (line) {
      file.header.push(line);
      if (/^(Binary files |GIT binary patch)/.test(line)) file.binary = true;
    }
  }
  return files;
}

const size = (lines: readonly string[]) => lines.reduce((n, l) => n + l.length + 1, 0);

export function piecesOf(diff: string, max: number): DiffPieces {
  const out: DiffPieces = { pieces: [], skipped: [], unreadable: [] };
  let piece: string[] = [];
  let used = 0;
  const close = () => {
    if (piece.length) out.pieces.push(piece.join('\n'));
    piece = [];
    used = 0;
  };
  for (const file of filesOf(diff)) {
    if (skippedFile(file.path)) { out.skipped.push(file.path); continue; }
    const head = size(file.header);
    // Each part of a split hunk repeats the file header and the hunk line, so a line must fit beside both.
    const room = (hunk: string[]) => max - head - hunk[0]!.length - 1;
    if (file.binary || file.hunks.some((h) => h.slice(1).some((l) => l.length + 1 > room(h)))) {
      out.unreadable.push(file.path);
      continue;
    }
    let headed = false;
    for (const hunk of file.hunks) {
      let open = false;
      for (const line of hunk.slice(1)) {
        const extra = line.length + 1 + (headed ? 0 : head) + (open ? 0 : hunk[0]!.length + 1);
        if (used + extra > max) {
          close();
          headed = false;
          open = false;
        }
        if (!headed) { piece.push(...file.header); used += head; headed = true; }
        if (!open) { piece.push(hunk[0]!); used += hunk[0]!.length + 1; open = true; }
        piece.push(line);
        used += line.length + 1;
      }
    }
  }
  close();
  return out;
}
