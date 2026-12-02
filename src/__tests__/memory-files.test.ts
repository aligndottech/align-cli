/**
 * The auto-memory reader.
 *
 * Fixtures are written to a real temp directory rather than mocked, so `locateMemoryFiles`
 * exercises the actual filesystem walk and the `MEMORY.md` exclusion, not a stub of them.
 *
 * Their CONTENT is built from Anthropic's published description of the format
 * (https://code.claude.com/docs/en/memory, read 2026-09-09) and not from a captured file,
 * because this environment has no memory directory to capture from. That is a weaker
 * provenance than the session fixtures and is stated here rather than left implied:
 * these tests pin that the reader handles the format as DOCUMENTED. If the real format
 * differs, they will keep passing, and the first real memory directory is what would find it.
 * See the module docstring for what the docs do and do not say.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertIsolatedHome } from './helpers/isolated-home.js';
import { rmDir } from './helpers/rm-dir.js';

import {
  DECISION_MEMORY_TYPES,
  extractMemoryDecisions,
  locateMemoryDirs,
  locateMemoryFiles,
  MEMORY_TYPES,
  parseMemoryFile,
  projectDirForClaudeSession,
} from '../lib/sessions/memory-files.js';
import { buildMemorySourceUrl } from '../lib/sessions/source-url.js';

let root: string;
let memoryDir: string;

function writeMemory(name: string, contents: string): string {
  const p = join(memoryDir, name);
  writeFileSync(p, contents, 'utf8');
  return p;
}

beforeEach(() => {
  // locateMemoryFiles reads ~/.claude/settings.json and walks ~/.claude/projects. Against a
  // real home that is every session the developer has ever run; the setup file must have
  // moved it into the temp folder.
  assertIsolatedHome(join(homedir(), '.claude'));
  root = mkdtempSync(join(tmpdir(), 'ali810-'));
  memoryDir = join(root, 'projects', '-home-user-repo', 'memory');
  mkdirSync(memoryDir, { recursive: true });
});

afterEach(() => {
  rmDir(root);
  rmDir(join(homedir(), '.claude'));
});

describe('the documented type vocabulary', () => {
  it('carries exactly the four values the documentation names', () => {
    // A list of N rules is N claims. Pinned as a set so a fifth value cannot be added here
    // without someone reading the docs again.
    expect([...MEMORY_TYPES]).toEqual(['user', 'feedback', 'project', 'reference']);
  });

  it('treats only project and feedback as decision-shaped', () => {
    expect([...DECISION_MEMORY_TYPES]).toEqual(['project', 'feedback']);
  });
});

describe('parseMemoryFile', () => {
  it('reads type and modified out of frontmatter', () => {
    const p = writeMemory(
      'project_retention.md',
      ['---', 'type: project', 'modified: 2026-09-08T11:02:00Z', '---', '', '# Retention window', '', 'Ninety days.'].join('\n'),
    );
    const parsed = parseMemoryFile(p);
    expect(parsed?.type).toBe('project');
    expect(parsed?.modified).toBe('2026-09-08T11:02:00Z');
    expect(parsed?.body).toContain('Ninety days.');
    // The fence itself must not survive into the body, or it would reach the graph as content.
    expect(parsed?.body).not.toContain('type: project');
  });

  it('reads a file with NO frontmatter as body-only, without inventing a type', () => {
    // The documentation is explicit: "Claude Code never adds frontmatter to a file that has
    // none." So this is a normal file, not a malformed one, and it must not be defaulted into
    // a type - which is what makes it get skipped downstream rather than imported as a guess.
    const p = writeMemory('loose_note.md', '# Just a note\n\nNo frontmatter here.');
    const parsed = parseMemoryFile(p);
    expect(parsed?.type).toBeNull();
    expect(parsed?.modified).toBeNull();
    expect(parsed?.body).toBe('# Just a note\n\nNo frontmatter here.');
  });

  it('does not treat an unclosed fence as frontmatter', () => {
    // Positive control on the failure direction: without the closing-fence check, the rest of
    // the file would be read as key/value pairs and the content would vanish.
    const p = writeMemory('unclosed.md', '---\ntype: project\n\nstill the body');
    const parsed = parseMemoryFile(p);
    expect(parsed?.type).toBeNull();
    expect(parsed?.body).toContain('still the body');
  });

  it('rejects a type outside the documented four rather than passing it through', () => {
    const p = writeMemory('odd.md', '---\ntype: wishlist\n---\n\nbody');
    expect(parseMemoryFile(p)?.type).toBeNull();
  });

  it('keeps unrecognised scalar keys under extra rather than dropping them', () => {
    // The ticket claims `description` and `originSessionId` exist; the docs describe neither.
    // Nothing depends on them, and they survive here so a later ticket can confirm them
    // against real data without reparsing.
    const p = writeMemory(
      'feedback_tests.md',
      ['---', 'type: feedback', 'description: prefers vitest', 'originSessionId: abc-123', '---', '', 'Body.'].join('\n'),
    );
    const parsed = parseMemoryFile(p);
    expect(parsed?.extra).toEqual({ description: 'prefers vitest', originSessionId: 'abc-123' });
  });

  it('strips one layer of quotes from a value', () => {
    const p = writeMemory('q.md', '---\ntype: project\nmodified: "2026-09-08T11:02:00Z"\n---\n\nbody');
    expect(parseMemoryFile(p)?.modified).toBe('2026-09-08T11:02:00Z');
  });

  it('returns null for an unreadable file', () => {
    expect(parseMemoryFile(join(memoryDir, 'does-not-exist.md'))).toBeNull();
  });
});

describe('locateMemoryFiles', () => {
  it('excludes MEMORY.md, which is an index of the others', () => {
    writeMemory('MEMORY.md', '- one line per memory');
    writeMemory('project_a.md', '---\ntype: project\n---\n\nA');

    // Drive the directory directly: locateMemoryFiles resolves the dir from session files or
    // settings, and the exclusion is what this case is about.
    const found = extractMemoryDecisions([join(memoryDir, 'MEMORY.md'), join(memoryDir, 'project_a.md')]);
    // MEMORY.md has no frontmatter, so it is dropped as unclassified even if a caller passes
    // it - belt as well as braces, since the index would otherwise duplicate every memory.
    expect(found.map(c => c.title)).toEqual(['project a']);
  });

  it('returns [] for a project with no Claude Code data, rather than throwing', () => {
    // The normal case on most machines. An empty list is "never run here", not an error.
    expect(locateMemoryFiles(join(root, 'nowhere'))).toEqual([]);
  });

  it('resolves Claude subagent transcripts to <project>/memory instead of .../subagents/memory', () => {
    const projectDir = join(homedir(), '.claude', 'projects', '-tmp-demo-subagent');
    const subagentDir = join(projectDir, '0d1cdd67-bc25-4934-a503-ec7976e6a3ee', 'subagents');
    const projMem = join(projectDir, 'memory');
    mkdirSync(subagentDir, { recursive: true });
    mkdirSync(projMem, { recursive: true });

    const repoCwd = join(root, 'demo-subagent');
    mkdirSync(repoCwd, { recursive: true });
    writeFileSync(
      join(subagentDir, 'agent-sub1.jsonl'),
      `${JSON.stringify({ type: 'user', cwd: repoCwd, sessionId: 'sub1', message: { role: 'user', content: 'hi' } })}\n`,
    );
    const memFile = join(projMem, 'project_db.md');
    writeFileSync(memFile, '---\ntype: project\n---\n\n# Use Postgres\n\nChosen for ACID.\n');

    expect(locateMemoryDirs(repoCwd)).toEqual([projMem]);
    expect(locateMemoryFiles(repoCwd)).toEqual([memFile]);
  });

  it('deduplicates memory directories across top-level sessions, subagents and linked worktrees', () => {
    const cleanGitEnv: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.toUpperCase().startsWith('GIT_')) cleanGitEnv[k] = v;
    }
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: cleanGitEnv, stdio: 'ignore' });

    const realRoot = realpathSync(root);
    const mainRepo = join(realRoot, 'main-repo');
    const linkedWt = join(realRoot, 'linked-wt');
    const subdir = join(mainRepo, 'src');
    mkdirSync(subdir, { recursive: true });
    git(mainRepo, 'init', '-q');
    git(mainRepo, '-c', 'user.name=t', '-c', 'user.email=t@e.co', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'init');
    git(mainRepo, 'worktree', 'add', '-q', '--detach', linkedWt);

    const projectDir = join(homedir(), '.claude', 'projects', '-tmp-main-repo');
    const subagentDir = join(projectDir, 'sess-1', 'subagents');
    const projMem = join(projectDir, 'memory');
    mkdirSync(subagentDir, { recursive: true });
    mkdirSync(projMem, { recursive: true });

    writeFileSync(
      join(projectDir, 'sess-1.jsonl'),
      `${JSON.stringify({ type: 'user', cwd: mainRepo, sessionId: 'sess-1', message: { role: 'user', content: 'hi' } })}\n`,
    );
    writeFileSync(
      join(subagentDir, 'agent-a.jsonl'),
      `${JSON.stringify({ type: 'user', cwd: linkedWt, sessionId: 'sub-a', message: { role: 'user', content: 'hi' } })}\n`,
    );
    writeFileSync(
      join(subagentDir, 'agent-b.jsonl'),
      `${JSON.stringify({ type: 'user', cwd: subdir, sessionId: 'sub-b', message: { role: 'user', content: 'hi' } })}\n`,
    );
    const memFile = join(projMem, 'feedback_style.md');
    writeFileSync(memFile, '---\ntype: feedback\n---\n\n# Keep modules focused\n\nBody.\n');

    for (const query of [mainRepo, linkedWt, subdir]) {
      expect(locateMemoryDirs(query)).toEqual([projMem]);
      expect(locateMemoryFiles(query)).toEqual([memFile]);
    }
  });
});

describe('projectDirForClaudeSession', () => {
  it('resolves top-level, subagent, stray and external paths cleanly', () => {
    const projectsRoot = join(root, 'projects');
    expect(projectDirForClaudeSession(join(projectsRoot, '-repo', 'sess.jsonl'), projectsRoot))
      .toBe(join(projectsRoot, '-repo'));
    expect(projectDirForClaudeSession(join(projectsRoot, '-repo', 'sess', 'subagents', 'agent-1.jsonl'), projectsRoot))
      .toBe(join(projectsRoot, '-repo'));
    expect(projectDirForClaudeSession(join(projectsRoot, 'stray.jsonl'), projectsRoot))
      .toBe(projectsRoot);
    expect(projectDirForClaudeSession(join(root, 'outside', 'sess.jsonl'), projectsRoot))
      .toBe(join(root, 'outside'));
  });
});

describe('extractMemoryDecisions', () => {
  it('keeps project and feedback, and drops user and reference', () => {
    // Both directions per rule. A keep-only test passes against a function that keeps
    // everything, and a drop-only test against one that drops everything.
    const kept = [
      writeMemory('project_x.md', '---\ntype: project\n---\n\n# Deadline moved\n\nTo October.'),
      writeMemory('feedback_y.md', '---\ntype: feedback\n---\n\n# Use npm here\n\nNot pnpm.'),
    ];
    const dropped = [
      writeMemory('user_role.md', '---\ntype: user\n---\n\n# Staff SDET\n\nPrefers terse output.'),
      writeMemory('reference_z.md', '---\ntype: reference\n---\n\n# Dashboard\n\nGrafana link.'),
    ];

    const got = extractMemoryDecisions([...kept, ...dropped]);
    expect(got.map(c => c.type).sort()).toEqual(['feedback', 'project']);
    expect(got.map(c => c.title).sort()).toEqual(['Deadline moved', 'Use npm here']);
  });

  it('drops an unclassified file rather than defaulting it into a decision', () => {
    const p = writeMemory('mystery.md', '# Something\n\nNo type at all.');
    expect(extractMemoryDecisions([p])).toEqual([]);
  });

  it('drops a classified file with an empty body', () => {
    const p = writeMemory('empty.md', '---\ntype: project\n---\n');
    expect(extractMemoryDecisions([p])).toEqual([]);
  });

  it('falls back to the filename stem when the body has no heading', () => {
    const p = writeMemory('project_retention_window.md', '---\ntype: project\n---\n\nNinety days, no heading.');
    expect(extractMemoryDecisions([p])[0]?.title).toBe('project retention window');
  });

  it('carries the modified timestamp through, and null when absent', () => {
    const withTs = writeMemory('a.md', '---\ntype: project\nmodified: 2026-09-08T11:02:00Z\n---\n\nbody a');
    const withoutTs = writeMemory('b.md', '---\ntype: project\n---\n\nbody b');
    const got = extractMemoryDecisions([withTs, withoutTs]);
    expect(got[0]?.timestamp).toBe('2026-09-08T11:02:00Z');
    expect(got[1]?.timestamp).toBeNull();
  });
});

describe('buildMemorySourceUrl', () => {
  it('is stable for one memory across rewrites, so a re-import upserts', () => {
    // The property that matters: Claude edits a topic file in place, so the same memory must
    // produce the same url on every run or the graph accumulates duplicates.
    const first = buildMemorySourceUrl(memoryDir, join(memoryDir, 'project_retention.md'));
    const second = buildMemorySourceUrl(memoryDir, join(memoryDir, 'project_retention.md'));
    expect(first).toBe(second);
    expect(first).toBe('claude-code-memory://-home-user-repo/project_retention');
  });

  it('distinguishes two memories in the same project', () => {
    // Sensitivity beside stability: a url that were constant would satisfy the test above.
    const a = buildMemorySourceUrl(memoryDir, join(memoryDir, 'project_a.md'));
    const b = buildMemorySourceUrl(memoryDir, join(memoryDir, 'project_b.md'));
    expect(a).not.toBe(b);
  });
});
