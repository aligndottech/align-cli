import chalk from 'chalk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { theme } from '../lib/agent/tui/theme.js';
import { banner, BRAND, commandIntro, MARK, TAGLINE_ACCENT, TAGLINE_LINES } from '../lib/brand.js';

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
  // Tom, 10 Nov: the 7-row block A looked bad next to Claude Code and Codex. The header is
  // now a blue triangle, the name and version, and the tagline: three rows, no pixel art.
  const plain = (o: Partial<Parameters<typeof banner>[0]> = {}) =>
    strip(banner({ version: '1.2.3', color: false, ...o })).split('\n');

  it('is three rows: mark, name and version, then the two tagline lines', () => {
    expect(plain()).toEqual([
      `${MARK}  Align® v1.2.3`,
      '   Your AI agents know the code.',
      "   They don't know the company.",
    ]);
  });

  it('indents the tagline three columns, under the name and in line with the prompt rail below', () => {
    // The setup prompts draw "│  " down the left, so their text starts at column 3.
    const [first, second] = plain();
    expect((first as string).indexOf('Align')).toBe(3);
    expect((second as string).indexOf('Your')).toBe(3);
  });

  it('paints the mark the dark-terminal blue on a dark terminal', () => {
    const out = banner({ version: '1.2.3', color: true, truecolor: true, dark: true });
    expect(out.split('\n')[0]).toContain(`\x1b[${ON_DARK}m${MARK}`);
  });

  it('paints the mark the light-terminal blue on a light terminal', () => {
    const out = banner({ version: '1.2.3', color: true, truecolor: true, dark: false });
    expect(out.split('\n')[0]).toContain(`\x1b[${ON_LIGHT}m${MARK}`);
  });

  it('leaves the mark plain with colour off', () => {
    expect(banner({ version: '1.2.3', color: false })).not.toContain(ESC);
  });

  it('uses 256 colours when truecolor is not available', () => {
    const rows = (dark: boolean) => banner({ version: '1.2.3', color: true, truecolor: false, dark }).split('\n');
    expect(rows(true)[0]).toContain(`\x1b[38;5;111m${MARK}`);
    expect(rows(true)[1]).toContain('38;5;231m');
    expect(rows(false)[0]).toContain(`\x1b[38;5;26m${MARK}`);
    expect(rows(false)[1]).toContain('38;5;17m');
  });

  it('sets the name bold and the version dim', () => {
    const first = banner({ version: '1.2.3', color: true, truecolor: true, dark: true }).split('\n')[0] as string;
    expect(first).toContain('\x1b[1mAlign®');
    expect(first).toContain('\x1b[2mv1.2.3');
  });

  it('writes the tagline white on a dark terminal and navy on a light one', () => {
    const line = (dark: boolean) => banner({ version: '1.2.3', color: true, truecolor: true, dark }).split('\n')[1] as string;
    expect(line(true)).toContain('38;2;255;255;255');
    expect(line(true)).not.toContain('38;2;2;40;99');
    expect(line(false)).toContain('38;2;2;40;99');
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

  it('carries the LIVE positioning line, not the retired tagline', () => {
    // 'Collaboration with clarity built in' is retired. The live line is the frontend
    // hero (align-frontend src/lib/seo.ts), and it is two lines.
    const out = strip(banner({ version: '0.25.0', color: false }));
    expect(out).toContain('Your AI agents know the code.');
    expect(out).toContain("They don't know the company.");
    expect(out).not.toMatch(/clarity built in/i);
  });
});

describe('only the accent phrase of the headline is blue', () => {
  // The accent is on "don't know the company." only; the rest takes the heading colour.
  const WHITE = '38;2;255;255;255';
  const lineWith = (needle: string) =>
    banner({ version: '1.2.3', color: true, truecolor: true, dark: true })
      .split('\n')
      // eslint-disable-next-line no-control-regex -- ESC is the thing under test here
      .find((l) => l.replace(/\x1b\[[0-9;]*m/g, '').includes(needle)) ?? '';

  it('renders the first headline line in the heading colour, not the accent', () => {
    const line = lineWith('know the code');
    expect(line).toContain(WHITE);
    // The blue mark is on the row above, so blue here could only come from the text.
    expect(line).not.toContain(ON_DARK);
  });

  it('splits the second line, colouring only the accent phrase', () => {
    const line = lineWith('know the company');
    expect(line).toContain(WHITE);   // "They "
    expect(line).toContain(ON_DARK); // "don't know the company."
  });

  it('starts the accent after "They "', () => {
    const [lead] = TAGLINE_LINES[1].split(TAGLINE_ACCENT);
    expect(lead).toBe('They ');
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
    const header = banner({ version: '1.2.3', color: true, truecolor: false, dark }).split('\n')[0];
    expect(header).toContain(`${ESC}[38;5;${code}m${MARK}`);
    for (const style of styles) expect(theme[style]('x')).toContain(`${ESC}[38;5;${code}m`);
  });
});
