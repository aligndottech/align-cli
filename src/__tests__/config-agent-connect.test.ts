import { describe, expect, it, vi } from 'vitest';
import { createConfigStore } from '../lib/config.js';

vi.mock('conf', () => {
  let store: Record<string, unknown> = {};
  return {
    default: class {
      constructor(opts: { defaults?: Record<string, unknown> }) { store = { ...(opts.defaults ?? {}) }; }
      get(k: string) { return store[k]; }
      set(k: string, v: unknown) { store[k] = v; }
      has(k: string) { return k in store; }
      delete(k: string) { delete store[k]; }
      clear() { store = {}; }
    },
  };
});

const REC = { env: 'prod', gatewayUrl: 'https://api.acme.example', clients: ['Claude Code'], connectedAt: '2026-12-07T12:00:00.000Z' };

describe('agent connect record (align connect agents --undo reads it)', () => {
  it('stores one record per destination name and reads each back', () => {
    const c = createConfigStore();
    c.setAgentConnect('prod-agent', REC);
    c.setAgentConnect('acme-agent', { ...REC, env: 'acme', clients: ['Codex'] });
    expect(c.getAgentConnect('prod-agent')).toEqual(REC);
    expect(c.getAgentConnect('acme-agent')).toMatchObject({ env: 'acme', clients: ['Codex'] });
  });

  it('answers null for a name that has none, including names that sit on Object.prototype', () => {
    const c = createConfigStore();
    expect(c.getAgentConnect('nothing-agent')).toBeNull();
    expect(c.getAgentConnect('constructor')).toBeNull();
    expect(c.getAgentConnect('__proto__')).toBeNull();
  });

  it('clears one record and leaves the others, and clearing a missing one is a no-op', () => {
    const c = createConfigStore();
    c.setAgentConnect('prod-agent', REC);
    c.setAgentConnect('acme-agent', REC);
    c.clearAgentConnect('prod-agent');
    c.clearAgentConnect('never-there');
    expect(c.getAgentConnect('prod-agent')).toBeNull();
    expect(c.getAgentConnect('acme-agent')).toEqual(REC);
  });

  it('holds no secret: the record has a token id and name at most, never a token', () => {
    const c = createConfigStore();
    c.saveTeamDestination('prod-agent', { gatewayUrl: 'https://api.acme.example', appUrl: 'https://app.acme.example', authToken: ['algt', 'dummy', 'secret'].join('_'), tenantId: 't1' });
    c.setAgentConnect('prod-agent', { ...REC, tokenId: '11111111-1111-4111-8111-111111111111', tokenName: 'align-agent-laptop' });
    expect(Object.keys(c.getAgentConnect('prod-agent')!).sort()).toEqual(['clients', 'connectedAt', 'env', 'gatewayUrl', 'tokenId', 'tokenName']);
    expect(JSON.stringify(c.getAgentConnect('prod-agent'))).not.toContain('dummy');
    expect(c.getEnvironment('prod-agent').authToken).toBe(['algt', 'dummy', 'secret'].join('_'));
  });
});
