import chalk from 'chalk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { theme } from '../lib/agent/tui/theme.js';
import { banner, BRAND, commandIntro, MARK } from '../lib/brand.js';

const ESC = '\x1b';
// eslint-disable-next-line no-control-regex -- ESC is the thing under test here
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');

// The accent is a lighter blue on a dark terminal and a deeper one on a light terminal.
const ON_DARK = '38;2;140;176;255';
const ON_LIGHT = '38;2;47;91;234';

describe('BRAND palette', () => {
  it('uses the exact brand hex values from the logo', () => {
    expect(BRAND).toEqual({ blue: '#8cb0ff', blueOnLight: '#2f5bea', navy: '#022863' });
  });
});

describe('the header', () => {
  // The header draws the Align logo: the peaked A with its counter, the blue bar and the two
  // feet, in half blocks, with the name and tagline beside it.
  const plain = (o: Partial<Parameters<typeof banner>[0]> = {}) =>
    strip(banner({ version: '1.2.3', color: false, columns: 80, ...o })).split('\n');
  const rows = (o: Partial<Parameters<typeof banner>[0]> = {}) =>
    banner({ version: '1.2.3', color: true, truecolor: true, dark: true, columns: 80, ...o }).split('\n');
  const WHITE = '38;2;255;255;255';
  const NAVY = '38;2;2;40;99';

  it('is the five-row logo with the name and tagline beside it', () => {
    expect(plain()).toEqual([
      '     ▄█▄',
      '   ▄█▀ ▀█▄      Align® v1.2.3',
      '  ▀▀▀▀▀▀▀▀▀     Your company decides.',
      '▀▀▀▀▀▀▀▀▀▀▀▀▀   Your AI follows.',
      ' ▀▀▀▀   ▀▀▀▀',
    ]);
  });

  it('paints only the bar blue, and the rest of the logo in the heading colour', () => {
    const out = rows();
    expect(out[3]).toContain(`\x1b[${ON_DARK}m▀▀▀▀▀▀▀▀▀▀▀▀▀`);
    for (const i of [0, 1, 2, 4]) {
      expect(out[i]).toContain(`\x1b[${WHITE}m`);
      expect(strip(out[i] as string).slice(0, 13)).toMatch(/[▄█▀]/);
    }
    for (const i of [0, 4]) expect(out[i]).not.toContain(ON_DARK);
  });

  it('draws the logo navy with the deeper blue bar on a light terminal', () => {
    const out = rows({ dark: false });
    expect(out[0]).toContain(`\x1b[${NAVY}m`);
    expect(out[3]).toContain(`\x1b[${ON_LIGHT}m▀`);
    expect(out[0]).not.toContain(WHITE);
  });

  it('emits no escape codes with colour off', () => {
    expect(banner({ version: '1.2.3', color: false, columns: 80 })).not.toContain(ESC);
  });

  it('uses 256 colours when truecolor is not available', () => {
    expect(rows({ truecolor: false })[3]).toContain('\x1b[38;5;111m▀');
    expect(rows({ truecolor: false })[0]).toContain('38;5;231m');
    expect(rows({ truecolor: false, dark: false })[3]).toContain('\x1b[38;5;26m▀');
    expect(rows({ truecolor: false, dark: false })[0]).toContain('38;5;17m');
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
  const WHITE = '38;2;255;255;255';
  const lineWith = (needle: string) =>
    banner({ version: '1.2.3', color: true, truecolor: true, dark: true, columns: 36 })
      .split('\n')
      .find((l) => strip(l).includes(needle)) ?? '';

  it('renders the first headline line in the heading colour, not the accent', () => {
    const line = lineWith('Your company decides.');
    expect(line).toContain(WHITE);
    expect(line).not.toContain(ON_DARK);
  });

  it('renders the second line in the accent', () => {
    expect(lineWith('Your AI follows.')).toContain(`\x1b[${ON_DARK}mYour AI follows.`);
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
    const out = commandIntro('align setup', { color: true, truecolor: true, dark: true });
    // eslint-disable-next-line no-control-regex -- ESC is the thing under test here
    expect(out).not.toMatch(/\x1b\[(45|44|105|104)m/);
  });

  it('is navy on the lighter blue on a dark terminal', () => {
    expect(commandIntro('align setup', { color: true, truecolor: true, dark: true }))
      .toBe(`\x1b[48;2;140;176;255m\x1b[38;2;2;40;99m align setup \x1b[0m`);
  });

  it('is white on the deeper blue on a light terminal, where navy on blue is hard to read', () => {
    expect(commandIntro('align setup', { color: true, truecolor: true, dark: false }))
      .toBe(`\x1b[48;2;47;91;234m\x1b[38;2;255;255;255m align setup \x1b[0m`);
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

  it.each(styles)('%s is the dark-terminal blue when the terminal background is dark', (style) => {
    vi.stubEnv('COLORFGBG', '15;0');
    expect(theme[style]('x')).toContain(ON_DARK);
  });

  it.each(styles)('%s is the light-terminal blue when the terminal background is light', (style) => {
    vi.stubEnv('COLORFGBG', '0;15');
    expect(theme[style]('x')).toContain(ON_LIGHT);
  });

  it('assumes a dark background when the terminal does not say', () => {
    vi.stubEnv('COLORFGBG', undefined);
    expect(theme.key('x')).toContain(ON_DARK);
  });

  // chalk would turn the lighter accent into bright white here, which is no accent at all.
  it.each(['15;0', '0;15'])('keeps a blue accent in a 16-colour terminal (COLORFGBG %s)', (fgbg) => {
    vi.stubEnv('COLORFGBG', fgbg);
    chalk.level = 1;
    for (const style of styles) expect(theme[style]('x')).toContain(`${ESC}[94m`);
  });

  it.each([
    ['dark', '15;0', true, 111],
    ['light', '0;15', false, 26],
  ] as const)('uses the same 256-colour accent as the header on a %s terminal', (_, fgbg, dark, code) => {
    vi.stubEnv('COLORFGBG', fgbg);
    chalk.level = 2;
    const header = banner({ version: '1.2.3', color: true, truecolor: false, dark, columns: 80 }).split('\n')[3];
    expect(header).toContain(`${ESC}[38;5;${code}m▀`);
    for (const style of styles) expect(theme[style]('x')).toContain(`${ESC}[38;5;${code}m`);
  });
});
