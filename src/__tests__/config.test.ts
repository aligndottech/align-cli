import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConfigStore, savedLlmConfig } from '../lib/config.js';

vi.mock('conf', () => {
  let store: Record<string, unknown> = {};
  return {
    default: class {
      private defaults: Record<string, unknown>;
      constructor(opts: { defaults?: Record<string, unknown> }) {
        this.defaults = opts.defaults ?? {};
        store = { ...this.defaults };
      }
      get(k: string) { return store[k]; }
      set(k: string, v: unknown) { store[k] = v; }
      has(k: string) { return k in store; }
      delete(k: string) { delete store[k]; }
      clear() { store = { ...this.defaults }; }
    },
  };
});

describe('config store', () => {
  // getEnvironment reads ALIGN_TOKEN, ALIGN_TENANT_ID and ALIGN_GATEWAY_URL, so
  // without this the outcome depends on whoever runs the suite. Not hypothetical: with
  // ALIGN_TOKEN exported, "clears stored token on logout" fails on the leaked value. The
  // environment is an input, so it belongs in the arrange step like any other.
  beforeEach(() => {
    vi.stubEnv('ALIGN_TOKEN', '');
    vi.stubEnv('ALIGN_TENANT_ID', '');
    vi.stubEnv('ALIGN_GATEWAY_URL', '');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('hasTeamDestination is false for builtins, prototype names and unknown names', () => {
    const c = createConfigStore();
    c.setAuthToken('prod', 't');
    expect(c.hasTeamDestination('prod')).toBe(false);
    expect(c.hasTeamDestination('constructor')).toBe(false);
    expect(c.hasTeamDestination('acme')).toBe(false);
    expect(c.listTeamDestinationNames()).toEqual([]);
  });

  it('a company is used only at the address that named it, however that address is written', () => {
    const c = createConfigStore();
    c.setAuthToken('prod', 't');
    vi.stubEnv('ALIGN_GATEWAY_URL', 'https://own.test');
    expect(c.setVerifiedTenantId('prod', { authToken: 't', gatewayUrl: 'https://own.test' }, 'B')).toBe(true);
    for (const same of ['https://own.test', 'https://own.test/', 'https://OWN.test:443']) {
      vi.stubEnv('ALIGN_GATEWAY_URL', same);
      expect(c.getEnvironment('prod').tenantId, same).toBe('B');
    }
    for (const other of ['', 'https://other.test', 'http://own.test', 'https://own.test/other']) {
      vi.stubEnv('ALIGN_GATEWAY_URL', other);
      expect(c.getEnvironment('prod'), other).toMatchObject({ authToken: 't', tenantId: null });
    }
    expect(c.savedSignIns()).toEqual([{ gatewayUrl: 'https://own.test', tenantId: 'B', authToken: 't' }]);
    // Another sign-in starts without a company, and without the address.
    c.setAuthToken('prod', 't2');
    expect(c.savedSignIns()).toEqual([{ gatewayUrl: 'https://api.align.tech', tenantId: null, authToken: 't2' }]);
  });
  it('a company saved by a version that kept no address is still used', () => {
    const c = createConfigStore();
    c.setAuthToken('prod', 't');
    c.setTenantId('prod', 'A');
    expect(c.getEnvironment('prod').tenantId).toBe('A');
  });

  it('stores, reads and clears the chosen launch agent', () => {
    const c = createConfigStore();
    expect(c.getAgent()).toBeUndefined();
    c.setAgent('claude-code');
    expect(c.getAgent()).toBe('claude-code');
    c.clearAgent();
    expect(c.getAgent()).toBeUndefined();
  });

  it('stores and reads the engine behind Align\'s own agent, separately from the launch agent', () => {
    const c = createConfigStore();
    expect(c.getAgentEngine()).toBeUndefined();
    c.setAgentEngine('claude');
    expect(c.getAgentEngine()).toBe('claude');
    c.setAgentEngine('align');
    expect(c.getAgentEngine()).toBe('align');
    expect(c.getAgent()).toBeUndefined();
  });

  it('ignores an engine name this CLI does not know (a newer CLI may have written it)', () => {
    const c = createConfigStore();
    c.setAgentEngine('codex' as never);
    expect(c.getAgentEngine()).toBeUndefined();
  });

  it('remembers how Align is used per repo, keyed by path (dots in a path are not key separators)', () => {
    const c = createConfigStore();
    expect(c.getRunChoice('/work/a.b')).toBeUndefined();
    c.setRunChoice('/work/a.b', 'keep');
    c.setRunChoice('/work/other', 'own');
    expect(c.getRunChoice('/work/a.b')).toBe('keep');
    expect(c.getRunChoice('/work/other')).toBe('own');
    c.setRunChoice('/work/a.b', 'own');
    expect(c.getRunChoice('/work/a.b')).toBe('own');
  });

  it('ignores a stored run choice this CLI does not know', () => {
    const c = createConfigStore();
    c.setRunChoice('/work/x', 'plugin' as never);
    expect(c.getRunChoice('/work/x')).toBeUndefined();
  });

  const entry = (over = {}) => ({ created: false, sha256: 'a', firstSha256: 'a', backup: 'made' as const, ...over });

  it('records written configs by path (dots in the path are not key separators) and drops only the finished ones', () => {
    const c = createConfigStore();
    expect(c.getWrittenConfigs()).toEqual({});
    c.recordWrittenConfig('/home/u/.cursor/mcp.json', entry());
    c.recordWrittenConfig('/home/u/.pi/agent/mcp.json', entry({ created: true }));
    expect(Object.keys(c.getWrittenConfigs()).sort()).toEqual(['/home/u/.cursor/mcp.json', '/home/u/.pi/agent/mcp.json']);
    c.dropWrittenConfigs(['/home/u/.cursor/mcp.json']);
    expect(Object.keys(c.getWrittenConfigs())).toEqual(['/home/u/.pi/agent/mcp.json']);
    c.dropWrittenConfigs(['/home/u/.pi/agent/mcp.json']);
    expect(c.getWrittenConfigs()).toEqual({});
  });

  it('a second record keeps the FIRST write\'s created flag, backup and first hash, and takes the new last hash (both directions)', () => {
    const c = createConfigStore();
    c.recordWrittenConfig('/a.json', entry({ created: true, backup: 'none', sha256: '1', firstSha256: '1' }));
    c.recordWrittenConfig('/a.json', entry({ created: false, backup: 'made', sha256: '2', firstSha256: '2' }));
    expect(c.getWrittenConfigs()['/a.json']).toMatchObject({ created: true, backup: 'none', sha256: '2', firstSha256: '1' });
    c.recordWrittenConfig('/b.json', entry({ created: false, backup: 'made', sha256: '1', firstSha256: '1' }));
    c.recordWrittenConfig('/b.json', entry({ created: true, backup: 'none', sha256: '2', firstSha256: '2' }));
    expect(c.getWrittenConfigs()['/b.json']).toMatchObject({ created: false, backup: 'made', sha256: '2', firstSha256: '1' });
  });

  it('remembers a refused write once (two files)', () => {
    const c = createConfigStore();
    expect(c.wasWriteRefused('/x/mcp.json')).toBe(false);
    c.markWriteRefused('/x/mcp.json');
    c.markWriteRefused('/x/mcp.json');
    expect(c.wasWriteRefused('/x/mcp.json')).toBe(true);
    expect(c.wasWriteRefused('/y/mcp.json')).toBe(false);
  });

  it('launch-off is set by undo and cleared by choosing an agent (both directions)', () => {
    const c = createConfigStore();
    expect(c.isLaunchOff()).toBe(false);
    c.setLaunchOff(true);
    expect(c.isLaunchOff()).toBe(true);
    c.setAgent('pi');
    expect(c.isLaunchOff()).toBe(false);
    c.setLaunchOff(true);
    c.setLaunchOff(false);
    expect(c.isLaunchOff()).toBe(false);
  });

  it('returns default gateway URL for local', () => {
    expect(createConfigStore().getEnvironment('local').gatewayUrl).toBe('http://localhost:8080');
  });

  it('returns default gateway URL for preview', () => {
    expect(createConfigStore().getEnvironment('preview').gatewayUrl).toBe('https://api.preview.align.tech');
  });

  it('returns default gateway URL for prod', () => {
    expect(createConfigStore().getEnvironment('prod').gatewayUrl).toBe('https://api.align.tech');
  });

  it('saves and retrieves auth token per env', () => {
    const c = createConfigStore();
    c.setAuthToken('preview', 'tok_abc');
    expect(c.getEnvironment('preview').authToken).toBe('tok_abc');
  });

  it('saves and retrieves tenant ID per env', () => {
    const c = createConfigStore();
    c.setTenantId('local', 'tenant-uuid');
    expect(c.getEnvironment('local').tenantId).toBe('tenant-uuid');
  });

  it('saves and retrieves ngrok URL', () => {
    const c = createConfigStore();
    c.setNgrokUrl('https://abc.ngrok-free.app');
    expect(c.getEnvironment('local').ngrokUrl).toBe('https://abc.ngrok-free.app');
  });

  it('defaults to prod env', () => {
    expect(createConfigStore().getDefaultEnv()).toBe('prod');
  });

  it('clears stored token on logout', () => {
    const c = createConfigStore();
    c.setAuthToken('prod', 'tok_123');
    expect(c.getEnvironment('prod').authToken).toBe('tok_123');
    c.clear('prod');
    expect(c.getEnvironment('prod').authToken).toBeNull();
  });

  // The state at the heart of the ticket is representable. No CLI flow produces it
  // (login-flow sets the token first and the tenant only after /me succeeds), so it is
  // reachable ONLY like this. Pinned because the guard downstream is written against it.
  it('ALIGN_TENANT_ID with no ALIGN_TOKEN yields a tenant that nothing authenticates', () => {
    vi.stubEnv('ALIGN_TENANT_ID', 'tenant-from-env');

    const env = createConfigStore().getEnvironment('prod');

    expect(env.tenantId).toBe('tenant-from-env');
    expect(env.authToken).toBeNull();
    // `auth` is what makes it unusable. The same shape under `demo` is how a local gateway
    // is meant to be addressed, which is why the client guard keys on mode, not on this.
    expect(env.mode).toBe('auth');
  });

  it('saves and retrieves connector cloudId', () => {
    const c = createConfigStore();
    c.setConnectorCloudId('prod', 'jira', 'a1b2c3-cloud-id');
    expect(c.getConnectorCloudId('prod', 'jira')).toBe('a1b2c3-cloud-id');
  });

  it('returns null for unknown connector cloudId', () => {
    const c = createConfigStore();
    expect(c.getConnectorCloudId('prod', 'confluence')).toBeNull();
  });

  it('cloudId is scoped per env and connector', () => {
    const c = createConfigStore();
    c.setConnectorCloudId('prod', 'jira', 'prod-cloud-id');
    c.setConnectorCloudId('preview', 'jira', 'preview-cloud-id');
    expect(c.getConnectorCloudId('prod', 'jira')).toBe('prod-cloud-id');
    expect(c.getConnectorCloudId('preview', 'jira')).toBe('preview-cloud-id');
  });

  // A free-tier provider key collected during `align setup` has to survive to the
  // NEXT invocation of `align ask`, which only reads `process.env` (local-llm.ts stays a pure
  // env-reader on purpose, so it is testable without filesystem I/O). So the key is persisted
  // here, the same way a local connector's read-only token already is, and hydrated back into
  // local-llm at CLI startup - see savedLlmConfig below.
  describe('provider keys', () => {
    it('returns null for a provider with no stored key', () => {
      expect(createConfigStore().getProviderKey('groq')).toBeNull();
    });

    it('saves and retrieves a provider key', () => {
      const c = createConfigStore();
      c.setProviderKey('groq', 'gsk_abc');
      expect(c.getProviderKey('groq')).toBe('gsk_abc');
    });

    it('keeps groq and gemini keys distinct', () => {
      const c = createConfigStore();
      c.setProviderKey('groq', 'gsk_groq');
      c.setProviderKey('gemini', 'gem_key');
      expect(c.getProviderKey('groq')).toBe('gsk_groq');
      expect(c.getProviderKey('gemini')).toBe('gem_key');
    });

    it('clears a stored key so hydration has nothing left to re-apply', () => {
      const c = createConfigStore();
      c.setProviderKey('groq', 'gsk_groq');
      c.clearProviderKey('groq');
      expect(c.getProviderKey('groq')).toBeNull();
    });

    it('clearing one provider leaves the other untouched', () => {
      const c = createConfigStore();
      c.setProviderKey('groq', 'gsk_groq');
      c.setProviderKey('gemini', 'gem_key');
      c.clearProviderKey('groq');
      expect(c.getProviderKey('groq')).toBeNull();
      expect(c.getProviderKey('gemini')).toBe('gem_key');
    });
  });

  // Install id and telemetry consent are global to the machine, not per-env - a
  // local-only user has no `environments` entry to hang either off (unlike authToken/tenantId).
  describe('anonymous local telemetry state', () => {
    it('generates a v4 UUID install id on first read', () => {
      const id = createConfigStore().getInstallId();
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    });

    it('is stable across repeated reads', () => {
      const c = createConfigStore();
      const first = c.getInstallId();
      const second = c.getInstallId();
      expect(second).toBe(first);
    });

    it('has no telemetry consent recorded by default', () => {
      expect(createConfigStore().getTelemetryConsent()).toBeUndefined();
    });

    it('persists a granted consent decision', () => {
      const c = createConfigStore();
      c.setTelemetryConsent('granted');
      expect(c.getTelemetryConsent()).toBe('granted');
    });

    // Second example for the same rule: pins that the value is read back, not just truthy.
    it('persists a declined consent decision distinctly from granted', () => {
      const c = createConfigStore();
      c.setTelemetryConsent('declined');
      expect(c.getTelemetryConsent()).toBe('declined');
    });
  });

  // H1: saved keys are handed to local-llm as data (setSavedLlmSource), never written into
  // process.env, where the coding agent bare `align` opens would inherit them.
  describe('savedLlmConfig', () => {
    it('collects every saved key and the saved preference', () => {
      const c = createConfigStore();
      c.setProviderKey('anthropic', 'sk-ant');
      c.setProviderKey('openrouter', 'sk-or');
      c.setLlmPreference({ provider: 'openrouter', model: 'm' });
      expect(savedLlmConfig(c)).toEqual({ keys: { anthropic: 'sk-ant', openrouter: 'sk-or' }, provider: 'openrouter', model: 'm' });
    });

    it('is empty when nothing is saved', () => {
      const c = createConfigStore();
      for (const p of ['anthropic', 'openrouter', 'groq', 'gemini'] as const) c.clearProviderKey(p);
      c.clearLlmPreference();
      expect(savedLlmConfig(c)).toEqual({ keys: {} });
    });
  });
});
