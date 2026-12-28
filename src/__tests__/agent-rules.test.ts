import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { type Platform, restorePlatform, setPlatform } from './helpers/platform.js';
import {
  ALIGN_NUDGE_END,
  ALIGN_NUDGE_START,
  projectFilesWithAlignText,
  setupAgentAlignment,
  writeAgentsNudge,
  writeClaudeCodeHook,
  writeClaudeCodeSessionHook,
  writeCursorRule,
  writeManagedNudge,
  writeProjectMcpConfig,
} from '../lib/agent-rules.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'align-rules-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function readJson(rel: string): Record<string, any> {
  return JSON.parse(readFileSync(join(dir, rel), 'utf8'));
}

describe('writeClaudeCodeHook', () => {
  it('writes a PostToolUse hook matching Write|Edit that runs the advisory check', () => {
    writeClaudeCodeHook(dir);
    const settings = readJson('.claude/settings.json');
    const groups = settings.hooks.PostToolUse;
    expect(Array.isArray(groups)).toBe(true);
    const group = groups.find((g: any) => g.matcher === 'Write|Edit');
    expect(group).toBeDefined();
    const cmd = group.hooks.find((h: any) => h.type === 'command');
    expect(cmd.command).toContain('align check --advisory');
    expect(typeof cmd.timeout).toBe('number');
  });

  it('also writes a PreToolUse hook matching Write|Edit (catch conflicts before the edit)', () => {
    writeClaudeCodeHook(dir);
    const groups = readJson('.claude/settings.json').hooks.PreToolUse;
    expect(Array.isArray(groups)).toBe(true);
    const group = groups.find((g: any) => g.matcher === 'Write|Edit');
    expect(group).toBeDefined();
    expect(group.hooks.find((h: any) => h.type === 'command').command).toContain('align check --advisory');
  });

  it('encodes a non-prod env into the hook command', () => {
    writeClaudeCodeHook(dir, 'preview');
    const settings = readJson('.claude/settings.json');
    const cmd = settings.hooks.PostToolUse[0].hooks[0].command;
    expect(cmd).toContain('--env preview');
  });

  it('omits --env for prod (the default)', () => {
    writeClaudeCodeHook(dir, 'prod');
    const cmd = readJson('.claude/settings.json').hooks.PostToolUse[0].hooks[0].command;
    expect(cmd).not.toContain('--env');
  });

  it('is idempotent - re-running does not duplicate the align hook group in either event', () => {
    writeClaudeCodeHook(dir);
    writeClaudeCodeHook(dir);
    const { hooks } = readJson('.claude/settings.json');
    for (const event of ['PreToolUse', 'PostToolUse']) {
      const alignGroups = hooks[event].filter((g: any) =>
        g.hooks?.some((h: any) => String(h.command).includes('align check --advisory')),
      );
      expect(alignGroups).toHaveLength(1);
    }
  });

  it('preserves unrelated existing settings and hooks', () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(
      join(dir, '.claude', 'settings.json'),
      JSON.stringify({
        model: 'opus',
        hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }] },
      }),
    );
    writeClaudeCodeHook(dir);
    const settings = readJson('.claude/settings.json');
    expect(settings.model).toBe('opus');
    const commands = settings.hooks.PostToolUse.flatMap((g: any) => g.hooks.map((h: any) => h.command));
    expect(commands).toContain('echo hi');
    expect(commands.some((c: string) => c.includes('align check --advisory'))).toBe(true);
  });

  it('throws on invalid existing JSON rather than clobbering it', () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'settings.json'), '{ not json');
    expect(() => writeClaudeCodeHook(dir)).toThrow();
  });
});

// The read-path counterpart to writeClaudeCodeHook. That one reaches the model
// on a Write/Edit (the write path); this one reaches it at SessionStart, unprompted - the
// gap named in the read-path work ("implicit read delivery ... does not exist anywhere yet").
describe('writeClaudeCodeSessionHook', () => {
  it('writes a SessionStart hook that runs `align context inject`', () => {
    writeClaudeCodeSessionHook(dir);
    const groups = readJson('.claude/settings.json').hooks.SessionStart;
    expect(Array.isArray(groups)).toBe(true);
    const cmd = groups[0].hooks.find((h: any) => h.type === 'command');
    expect(cmd.command).toBe('align context inject');
    expect(typeof cmd.timeout).toBe('number');
  });

  // Every documented `source` (startup/resume/clear/compact/fork) should get the
  // injection - a compacted or resumed session may have dropped the graph content from
  // its summary, so there's no source worth excluding by default.
  it('matches every documented SessionStart source, not just startup', () => {
    writeClaudeCodeSessionHook(dir);
    const group = readJson('.claude/settings.json').hooks.SessionStart[0];
    for (const source of ['startup', 'resume', 'clear', 'compact', 'fork']) {
      expect(new RegExp(`^(${group.matcher})$`).test(source)).toBe(true);
    }
  });

  it('is idempotent - re-running does not duplicate the SessionStart hook group', () => {
    writeClaudeCodeSessionHook(dir);
    writeClaudeCodeSessionHook(dir);
    const groups = readJson('.claude/settings.json').hooks.SessionStart;
    const alignGroups = groups.filter((g: any) =>
      g.hooks?.some((h: any) => String(h.command).includes('align context inject')),
    );
    expect(alignGroups).toHaveLength(1);
  });

  it('preserves an existing PreToolUse/PostToolUse hook written by writeClaudeCodeHook', () => {
    writeClaudeCodeHook(dir);
    writeClaudeCodeSessionHook(dir);
    const { hooks } = readJson('.claude/settings.json');
    expect(hooks.PostToolUse[0].hooks[0].command).toContain('align check --advisory');
    expect(hooks.SessionStart[0].hooks[0].command).toBe('align context inject');
  });

  it('preserves unrelated existing settings and SessionStart hooks', () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(
      join(dir, '.claude', 'settings.json'),
      JSON.stringify({
        model: 'opus',
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] },
      }),
    );
    writeClaudeCodeSessionHook(dir);
    const settings = readJson('.claude/settings.json');
    expect(settings.model).toBe('opus');
    const commands = settings.hooks.SessionStart.flatMap((g: any) => g.hooks.map((h: any) => h.command));
    expect(commands).toContain('echo hi');
    expect(commands.some((c: string) => c.includes('align context inject'))).toBe(true);
  });

  it('throws on invalid existing JSON rather than clobbering it', () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'settings.json'), '{ not json');
    expect(() => writeClaudeCodeSessionHook(dir)).toThrow();
  });
});

describe('writeManagedNudge', () => {
  it('creates CLAUDE.md with a marker-delimited Align block when none exists', () => {
    writeManagedNudge(dir);
    const md = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
    expect(md).toContain(ALIGN_NUDGE_START);
    expect(md).toContain(ALIGN_NUDGE_END);
    expect(md.toLowerCase()).toContain('align');
  });

  it('appends to existing CLAUDE.md without dropping prior content', () => {
    writeFileSync(join(dir, 'CLAUDE.md'), '# My project\n\nSome rules.\n');
    writeManagedNudge(dir);
    const md = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
    expect(md).toContain('# My project');
    expect(md).toContain('Some rules.');
    expect(md).toContain(ALIGN_NUDGE_START);
  });

  it('replaces the managed block on re-run instead of duplicating it', () => {
    writeManagedNudge(dir);
    writeManagedNudge(dir);
    const md = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
    expect(md.split(ALIGN_NUDGE_START)).toHaveLength(2); // exactly one block
    expect(md.split(ALIGN_NUDGE_END)).toHaveLength(2);
  });
});

describe('writeAgentsNudge', () => {
  it('creates AGENTS.md with a marker-delimited Align block when none exists', () => {
    writeAgentsNudge(dir);
    const md = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    expect(md).toContain(ALIGN_NUDGE_START);
    expect(md).toContain(ALIGN_NUDGE_END);
    expect(md.toLowerCase()).toContain('decision');
  });

  it('is agent-neutral - does not reference Claude Code hooks (the generic cross-agent file)', () => {
    writeAgentsNudge(dir);
    const md = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    expect(md.toLowerCase()).not.toContain('claude code hook');
  });

  it('appends to an existing AGENTS.md without dropping prior content', () => {
    writeFileSync(join(dir, 'AGENTS.md'), '# My agents\n\nHouse rules.\n');
    writeAgentsNudge(dir);
    const md = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    expect(md).toContain('# My agents');
    expect(md).toContain('House rules.');
    expect(md).toContain(ALIGN_NUDGE_START);
  });

  it('replaces the managed block on re-run instead of duplicating it', () => {
    writeAgentsNudge(dir);
    writeAgentsNudge(dir);
    const md = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    expect(md.split(ALIGN_NUDGE_START)).toHaveLength(2);
  });

  // A host that prefixes MCP tool names with the server has no bare `align_` tool, so a nudge
  // naming only the bare form sends that agent looking for something it cannot call. Both
  // forms cost one clause and cover either naming without a host branch in the shared file.
  it('names the tools in both forms, so a host that prefixes MCP tool names resolves them', () => {
    writeAgentsNudge(dir);
    writeManagedNudge(dir);
    for (const f of ['AGENTS.md', 'CLAUDE.md']) {
      const md = readFileSync(join(dir, f), 'utf8');
      expect(md, f).toContain('`align_check_alignment`');
      expect(md, f).toContain('`mcp__align__align_check_alignment`');
      expect(md, f).toContain('`align_ask`');
      expect(md, f).toContain('`mcp__align__align_ask`');
    }
  });
});

describe('writeCursorRule', () => {
  it('writes .cursor/rules/align.mdc mentioning the decision graph', () => {
    writeCursorRule(dir);
    const rule = readFileSync(join(dir, '.cursor', 'rules', 'align.mdc'), 'utf8');
    expect(rule.toLowerCase()).toContain('align');
    expect(rule.toLowerCase()).toContain('decision');
  });
});

describe('writeProjectMcpConfig', () => {
  // Both platforms are stated rather than inherited: what this writer emits is now
  // platform-conditional everywhere EXCEPT here, and a test that took the runner's platform
  // could not tell the exception from the rule.
  afterEach(restorePlatform);

  it.each(['linux', 'darwin', 'win32'] as Platform[])(
    'writes .mcp.json with the align stdio server, portable on %s',
    (platform) => {
      setPlatform(platform);
      writeProjectMcpConfig(dir);
      const cfg = readJson('.mcp.json');
      // No `cmd /c` wrapper even on Windows: this file is committed and read by the whole
      // team, so a Windows-only command here breaks every other checkout. The Windows
      // machine's own wrapper lives in its user-level config, which mcp-setup.ts writes.
      expect(cfg.mcpServers.align).toEqual({ command: 'align', args: ['mcp'] });
    },
  );

  // .mcp.json is the SHARED, committed file that pi, Claude Code and others all read,
  // so it must stay host-neutral. pi's exposure belongs in the pi-owned override
  // written by mcp-setup, not here.
  it('omits host-specific fields so the shared file stays portable', () => {
    writeProjectMcpConfig(dir);
    expect(readJson('.mcp.json').mcpServers.align).not.toHaveProperty('exposure');
  });

  it('encodes a non-prod env into the args', () => {
    writeProjectMcpConfig(dir, 'local');
    expect(readJson('.mcp.json').mcpServers.align.args).toEqual(['mcp', '--env', 'local']);
  });

  it('merges into an existing .mcp.json without dropping other servers', () => {
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
    writeProjectMcpConfig(dir);
    const cfg = readJson('.mcp.json');
    expect(cfg.mcpServers.other).toEqual({ command: 'x' });
    expect(cfg.mcpServers.align).toBeDefined();
  });

  it('is idempotent - a re-run leaves exactly one align entry', () => {
    writeProjectMcpConfig(dir);
    writeProjectMcpConfig(dir);
    const keys = Object.keys(readJson('.mcp.json').mcpServers);
    expect(keys.filter(k => k === 'align')).toHaveLength(1);
  });

  it('throws rather than clobbering a .mcp.json containing invalid JSON', () => {
    writeFileSync(join(dir, '.mcp.json'), 'not json{{{');
    expect(() => writeProjectMcpConfig(dir)).toThrow('invalid JSON');
    expect(readFileSync(join(dir, '.mcp.json'), 'utf8')).toBe('not json{{{');
  });
});

describe('setupAgentAlignment', () => {
  it('writes all agent-rule artifacts (incl. generic AGENTS.md) and reports what it wrote', () => {
    const written = setupAgentAlignment({ cwd: dir, env: 'prod' });
    expect(existsSync(join(dir, '.claude', 'settings.json'))).toBe(true);
    expect(existsSync(join(dir, 'CLAUDE.md'))).toBe(true);
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(true);
    expect(existsSync(join(dir, '.cursor', 'rules', 'align.mdc'))).toBe(true);
    expect(written).toEqual(
      expect.arrayContaining(['.claude/settings.json', 'CLAUDE.md', 'AGENTS.md', '.cursor/rules/align.mdc']),
    );
  });

  // The read-path hook rides the same committed file as the write-path one, so
  // there's no new path to report - but setup must wire both into it.
  it('also wires the SessionStart (read-path) hook into the same .claude/settings.json', () => {
    setupAgentAlignment({ cwd: dir, env: 'prod' });
    const { hooks } = readJson('.claude/settings.json');
    expect(hooks.SessionStart[0].hooks[0].command).toBe('align context inject');
  });

  it('writes the deterministic hook shim for every host that supports one, and reports each', () => {
    const written = setupAgentAlignment({ cwd: dir, env: 'prod' });
    expect(existsSync(join(dir, '.pi', 'extensions', 'align.ts'))).toBe(true);
    expect(existsSync(join(dir, '.gemini', 'settings.json'))).toBe(true);
    expect(written).toEqual(
      expect.arrayContaining(['.claude/settings.json', '.pi/extensions/align.ts', '.gemini/settings.json']),
    );
  });

  it('also writes the shared .mcp.json and reports it', () => {
    const written = setupAgentAlignment({ cwd: dir, env: 'prod' });
    expect(existsSync(join(dir, '.mcp.json'))).toBe(true);
    expect(written).toContain('.mcp.json');
  });

  // The file is committed, so it has to work for teammates on the default env.
  it('leaves the default prod env out of the committed .mcp.json args', () => {
    setupAgentAlignment({ cwd: dir, env: 'prod' });
    expect(readJson('.mcp.json').mcpServers.align.args).toEqual(['mcp']);
  });

  it('writes a non-default env into the committed .mcp.json args', () => {
    setupAgentAlignment({ cwd: dir, env: 'local' });
    expect(readJson('.mcp.json').mcpServers.align.args).toEqual(['mcp', '--env', 'local']);
  });
});

describe('setupAgentAlignment - Oh My Pi', () => {
  it('writes the omp extension and reports it', () => {
    const written = setupAgentAlignment({ cwd: dir, env: 'prod' });
    expect(existsSync(join(dir, '.omp', 'extensions', 'align.ts'))).toBe(true);
    expect(written).toContain('.omp/extensions/align.ts');
  });

  // omp reads the shared .mcp.json itself, so a second project entry would only be a second writer of it.
  it('writes no omp MCP file of its own', () => {
    setupAgentAlignment({ cwd: dir, env: 'prod' });
    expect(existsSync(join(dir, '.omp', 'mcp.json'))).toBe(false);
  });

  // An undo with no record names these files instead of removing them, so one it misses is never mentioned.
  it('every file setup writes is found again by the text align puts in it', () => {
    const written = setupAgentAlignment({ cwd: dir, env: 'prod' });
    expect(written).toContain('.omp/extensions/align.ts');
    expect(projectFilesWithAlignText(dir).sort()).toEqual([...written].sort());
  });
});

describe('setupAgentAlignment - OpenCode', () => {
  it('writes the OpenCode plugin and reports it', () => {
    const written = setupAgentAlignment({ cwd: dir, env: 'prod' });
    expect(existsSync(join(dir, '.opencode', 'plugins', 'align.js'))).toBe(true);
    expect(written).toContain('.opencode/plugins/align.js');
  });
});

/**
 * The hook's finding goes to the model only. Unless the agent says so, a user cannot tell a
 * check that ran from one that never fired - both look like nothing. Every instruction
 * surface asks the agent to say, in one line, what Align surfaced.
 */
describe('the agent tells the user what Align surfaced', () => {
  const SAY = /tell the user in one line which decision/;

  it('CLAUDE.md, AGENTS.md and the Cursor rule all ask for the one-line mention', () => {
    writeManagedNudge(dir);
    writeAgentsNudge(dir);
    writeCursorRule(dir);
    for (const f of ['CLAUDE.md', 'AGENTS.md', join('.cursor', 'rules', 'align.mdc')]) {
      expect(readFileSync(join(dir, f), 'utf8')).toMatch(SAY);
    }
  });

  it('CLAUDE.md says the hooks surface RELATED decisions, which is what they do (they do not adjudicate)', () => {
    writeManagedNudge(dir);
    const text = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
    expect(text).toContain('hooks also surface related decisions automatically');
    expect(text).not.toContain('surface conflicting decisions');
  });
});

// A repo with only git and docs connected was told its graph spans Slack, Jira, GitHub and Linear. The block
// is written for every repo, so it names no tool: it says what the graph holds, from what the project connected.
describe('the instruction block does not name sources the project may not have', () => {
  it.each([
    ['CLAUDE.md', () => writeManagedNudge(dir)],
    ['AGENTS.md', () => writeAgentsNudge(dir)],
    ['.cursor/rules/align.mdc', () => writeCursorRule(dir)],
  ] as const)('%s', (file, write) => {
    expect(write()).toBe(true);
    const text = readFileSync(join(dir, file), 'utf8');
    expect(text).toMatch(/what was decided, why, and by whom/);
    expect(text).not.toMatch(/Slack|Jira|Linear/);
    expect(text).toMatch(/connected/);
  });
});
