import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isUntouchedMachine } from '../lib/not-set-up.js';
import { isAlignSetUp } from '../lib/setup-state.js';

vi.mock('../lib/setup-state.js', () => ({ isAlignSetUp: vi.fn(() => false) }));

const noTeam = { listTeamDestinationNames: () => [] };

describe('"not set up on this machine" is only said when nothing was ever chosen', () => {
  beforeEach(() => { vi.mocked(isAlignSetUp).mockReturnValue(false); });

  it('true with no env typed, no saved setup and no team', () => {
    expect(isUntouchedMachine(undefined, noTeam)).toBe(true);
  });
  it('false once an env is typed', () => {
    expect(isUntouchedMachine('prod', noTeam)).toBe(false);
  });
  it('false when a team was joined', () => {
    expect(isUntouchedMachine(undefined, { listTeamDestinationNames: () => ['acme'] })).toBe(false);
  });
  it('false when a login, a local graph, ALIGN_ENV or ALIGN_TOKEN is there', () => {
    vi.mocked(isAlignSetUp).mockReturnValue(true);
    expect(isUntouchedMachine(undefined, noTeam)).toBe(false);
  });
});
