import chalk from 'chalk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { theme } from '../lib/agent/tui/theme.js';
import { banner, BRAND, commandIntro, MARK } from '../lib/brand.js';

const ESC = '\x1b';
// eslint-disable-next-line no-control-regex -- ESC is the thing under test here
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

// One blue for every terminal. The letter and headline use the terminal's own text colour, so nothing here
// depends on guessing whether the background is dark.
const ACCENT = '38;2;75;123;255';
// eslint-disable-next-line no-control-regex -- ESC is the thing under test here
const colourCodes = (line: string) => line.match(/\x1b\[[34]8;[0-9;]*m/g) ?? [];

describe('BRAND palette', () => {
  it('is one blue that reads on a dark and on a light background', () => {
    expect(BRAND).toEqual({ blue: '#4b7bff' });
  });
});

describe('the header', () => {
  // The header draws the Align logo: the peaked A with its counter, the blue bar and the two
  // feet, in half blocks, with the name and tagline beside it.
  const plain = (o: Partial<Parameters<typeof banner>[0]> = {}) =>
    strip(banner({ version: '1.2.3', color: false, columns: 80, ...o })).split('\n');
  const rows = (o: Partial<Parameters<typeof banner>[0]> = {}) =>
    banner({ version: '1.2.3', color: true, truecolor: true, columns: 80, ...o }).split('\n');

  it('is the five-row logo with the name and tagline beside it', () => {
    expect(plain()).toEqual([
      '     ▄█▄',
      '   ▄█▀ ▀█▄      Align® v1.2.3',
      '  ▀▀▀▀▀▀▀▀▀     Your company decides.',
      '▀▀▀▀▀▀▀▀▀▀▀▀▀   Your AI follows.',
      ' ▀▀▀▀   ▀▀▀▀',
    ]);
  });

  it('paints only the bar, and leaves the rest of the logo in the terminal\'s own colour', () => {
    const out = rows();
    expect(out[3]).toContain(`\x1b[${ACCENT}m▀▀▀▀▀▀▀▀▀▀▀▀▀`);
    for (const i of [0, 4]) expect(colourCodes(out[i] as string)).toEqual([]);
    expect(colourCodes(out[1] as string)).toEqual([]);
    expect(colourCodes(out[2] as string)).toEqual([]);
  });

  // A terminal that says it is light, or dark, or nothing, gets the same bytes: there is one logo.
  it('ignores what the terminal says about its background', () => {
    const drawn = ['15;0', '0;15', undefined].map((fgbg) => {
      vi.stubEnv('COLORFGBG', fgbg);
      return rows().join('\n');
    });
    vi.unstubAllEnvs();
    expect(new Set(drawn).size).toBe(1);
  });

  it('emits no escape codes with colour off', () => {
    expect(banner({ version: '1.2.3', color: false, columns: 80 })).not.toContain(ESC);
  });

  it('uses 256 colours when truecolor is not available', () => {
    expect(rows({ truecolor: false })[3]).toContain('\x1b[38;5;69m▀');
    expect(colourCodes(rows({ truecolor: false })[0] as string)).toEqual([]);
  });

  it('sets the name bold and the version dim', () => {
    expect(rows()[1]).toContain('\x1b[1mAlign®');
    expect(rows()[1]).toContain('\x1b[2mv1.2.3');
  });

  // The widest row is the logo (13), a gap (3) and 'Your company decides.' (21): 37 columns.
  it('keeps the full logo at exactly the width it needs', () => {
    const out = plain({ columns: 37 });
    expect(out).toHaveLength(5);
    expect(Math.max(...out.map((l) => l.length))).toBe(37);
  });

  it('falls back to the one-glyph header one column narrower, so nothing wraps', () => {
    expect(plain({ columns: 36 })).toEqual([
      `${MARK}  Align® v1.2.3`,
      '   Your company decides.',
      '   Your AI follows.',
    ]);
  });

  it('treats a terminal that reports no width as a wide one', () => {
    // A pty with no size set reports 0 columns; that is "unknown", not "zero wide".
    expect(plain({ columns: 0 })).toHaveLength(5);
  });
});

describe('banner', () => {
  it('shows the wordmark and the registered mark, not TM', () => {
    // Align is a REGISTERED trademark, so the correct symbol is the R one.
    const out = strip(banner({ version: '0.25.0', color: false }));
    expect(out).toContain('Align');
    expect(out).toContain('®');
    expect(out).not.toContain('™');
  });

  it('shows the version', () => {
    expect(strip(banner({ version: '0.25.0', color: false }))).toContain('0.25.0');
  });

  it('carries the LIVE positioning line, not a retired one', () => {
    // The live line is the Control headline on align.tech (align-frontend src/lib/seo.ts).
    const out = strip(banner({ version: '0.25.0', color: false }));
    expect(out).toContain('Your company decides.');
    expect(out).toContain('Your AI follows.');
    expect(out).not.toMatch(/clarity built in|know the company/i);
  });
});

describe('only the second headline line is blue', () => {
  const lineWith = (needle: string) =>
    banner({ version: '1.2.3', color: true, truecolor: true, columns: 36 })
      .split('\n')
      .find((l) => strip(l).includes(needle)) ?? '';

  it('renders the first headline line in the terminal\'s own colour', () => {
    expect(lineWith('Your company decides.')).toContain('Your company decides.');
    expect(colourCodes(lineWith('Your company decides.'))).toEqual([]);
  });

  it('renders the second line in the accent', () => {
    expect(lineWith('Your AI follows.')).toContain(`\x1b[${ACCENT}mYour AI follows.`);
  });
});

describe('the banner claims nothing it cannot know', () => {
  it('shows the version and no graph label', () => {
    // The banner prints BEFORE either caller knows which graph is in play:
    // setup.ts:527 runs before the cloud/local decision at 535, and
    // default-action.ts:28 runs before hasLocal/hasCloud are read at 34-35. A
    // "local graph" style context line was therefore unfillable by construction,
    // and naming the wrong graph is worse than naming none - a personal cloud user
    // told they are local would reasonably conclude their data never left the
    // machine. Tom caught this on 2026-08-31 reading a preview.
    const out = strip(banner({ version: '9.9.9', color: false }));
    expect(out).toContain('v9.9.9');
    expect(out).not.toMatch(/local graph|personal cloud|preview/i);
  });
});

describe('commandIntro', () => {
  it('keeps the command label', () => {
    expect(strip(commandIntro('align setup', { color: false }))).toContain('align setup');
  });

  it('drops the off-brand magenta and ANSI blue the CLI used before', () => {
    // 15 intros were bgMagenta / bgBlue / unstyled. One helper, the brand colour, everywhere.
    const out = commandIntro('align setup', { color: true, truecolor: true });
    // eslint-disable-next-line no-control-regex -- ESC is the thing under test here
    expect(out).not.toMatch(/\x1b\[(45|44|105|104)m/);
  });

  it('is white on the brand blue, which reads on any terminal', () => {
    expect(commandIntro('align setup', { color: true, truecolor: true }))
      .toBe(`\x1b[1m\x1b[48;2;75;123;255m\x1b[38;2;255;255;255m align setup \x1b[0m`);
  });
});

describe('agent screen theme', () => {
  const level = chalk.level;
  beforeEach(() => {
    chalk.level = 3;
  });
  afterEach(() => {
    chalk.level = level;
    vi.unstubAllEnvs();
  });

  const styles = ['brand', 'link', 'key'] as const;

  it.each(styles)('%s is the brand blue', (style) => {
    expect(theme[style]('x')).toContain(ACCENT);
  });

  // A 16-colour terminal has its own blue; bright white would be no accent at all.
  it('keeps a blue accent in a 16-colour terminal', () => {
    chalk.level = 1;
    for (const style of styles) expect(theme[style]('x')).toContain(`${ESC}[94m`);
  });

  it('uses the same 256-colour accent as the header', () => {
    chalk.level = 2;
    const header = banner({ version: '1.2.3', color: true, truecolor: false, columns: 80 }).split('\n')[3];
    expect(header).toContain(`${ESC}[38;5;69m▀`);
    for (const style of styles) expect(theme[style]('x')).toContain(`${ESC}[38;5;69m`);
  });
});
