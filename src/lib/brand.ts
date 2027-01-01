/**
 * Align brand rendering for the terminal.
 *
 * The header draws the logo beside the name, version and tagline: the peaked A with its
 * counter, the blue bar, and the two feet. It uses only half blocks, which every terminal
 * font has (they are in code page 437) and which terminals paint without gaps. A terminal
 * too narrow for it gets a one-glyph header instead, so nothing wraps.
 *
 * On a dark terminal the navy of the logo is rendered WHITE, following the logo's white
 * knockout: navy on a dark background is invisible. The blue accent has two shades for the
 * same reason, a lighter one for dark terminals and a deeper one for light ones.
 */

export const BRAND = {
  /** The accent on a dark background. */
  blue: '#8cb0ff',
  /** The accent on a light background. */
  blueOnLight: '#2f5bea',
  navy: '#022863',
} as const;

const BLUE_RGB: [number, number, number] = [140, 176, 255];
const BLUE_ON_LIGHT_RGB: [number, number, number] = [47, 91, 234];
const NAVY_RGB: [number, number, number] = [2, 40, 99];
const WHITE_RGB: [number, number, number] = [255, 255, 255];

// 256-colour approximations, for terminals that report colour but not truecolor.
const BLUE_256 = 111;
const BLUE_ON_LIGHT_256 = 26;
const NAVY_256 = 17;
const WHITE_256 = 231;

/** The one-glyph mark, for where the logo does not fit. */
export const MARK = '▲';

/** The logo: the A and its counter, the bar (LOGO_BAR), and the feet. 13 cells wide. */
const LOGO = [
  '     ▄█▄     ',
  '   ▄█▀ ▀█▄   ',
  '  ▀▀▀▀▀▀▀▀▀  ',
  '▀▀▀▀▀▀▀▀▀▀▀▀▀',
  ' ▀▀▀▀   ▀▀▀▀ ',
] as const;
const LOGO_BAR = 3;
const LOGO_GAP = '   ';

/**
 * The Control headline on align.tech (align-frontend src/lib/seo.ts). The second line is
 * drawn in the brand blue.
 */
export const TAGLINE_LINES = ['Your company decides.', 'Your AI follows.'] as const;

/** The setup prompts draw "│  " down the left, so their text starts at column 3. */
const INDENT = '   ';

export interface RenderOptions {
  /** Emit ANSI at all. Defaults to "stdout is a TTY and NO_COLOR is unset". */
  color?: boolean;
  /** Use 24-bit colour. Defaults to reading COLORTERM. */
  truecolor?: boolean;
  /** Dark terminal background, which decides whether text is white or navy. */
  dark?: boolean;
}

function resolveColor(o: RenderOptions): boolean {
  if (typeof o.color === 'boolean') return o.color;
  // NO_COLOR is honoured whatever its value, per the no-color.org convention: the
  // variable's PRESENCE is the signal, so `NO_COLOR=0` still disables colour.
  if (process.env['NO_COLOR'] !== undefined) return false;
  return Boolean(process.stdout.isTTY);
}

function resolveTruecolor(o: RenderOptions): boolean {
  if (typeof o.truecolor === 'boolean') return o.truecolor;
  const ct = process.env['COLORTERM'] ?? '';
  return ct === 'truecolor' || ct === '24bit';
}

function resolveDark(o: RenderOptions): boolean {
  if (typeof o.dark === 'boolean') return o.dark;
  // COLORFGBG is "fg;bg"; a bg of 0-6 or 8 means a dark background. Absent on most
  // terminals, and dark is the safer default: white text on an unexpectedly light
  // background is faint, whereas navy on an unexpectedly dark one is unreadable.
  const fgbg = process.env['COLORFGBG'];
  if (fgbg) {
    const bg = Number(fgbg.split(';').pop());
    if (Number.isFinite(bg)) return bg <= 6 || bg === 8;
  }
  return true;
}

/** The accent as a hex string, for callers that style with chalk. */
export function accentHex(o: RenderOptions = {}): string {
  return resolveDark(o) ? BRAND.blue : BRAND.blueOnLight;
}

/**
 * The accent as a 256-colour code. Chosen by hand: chalk's nearest match for the light
 * background blue is much fainter on white.
 */
export function accent256(o: RenderOptions = {}): number {
  return resolveDark(o) ? BLUE_256 : BLUE_ON_LIGHT_256;
}

function fg(rgb: [number, number, number], c256: number, truecolor: boolean): string {
  return truecolor ? `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m` : `\x1b[38;5;${c256}m`;
}

function bg(rgb: [number, number, number], c256: number, truecolor: boolean): string {
  return truecolor ? `\x1b[48;2;${rgb[0]};${rgb[1]};${rgb[2]}m` : `\x1b[48;5;${c256}m`;
}

const RESET = '\x1b[0m';

export interface BannerOptions extends RenderOptions {
  version: string;
  /** Terminal width. Defaults to stdout's; 0 or absent means unknown, so assume wide. */
  columns?: number;
}

/** The header: the logo with the name, version and tagline beside it. */
export function banner(opts: BannerOptions): string {
  const color = resolveColor(opts);
  const truecolor = resolveTruecolor(opts);
  const dim = color ? '\x1b[2m' : '';
  const bold = color ? '\x1b[1m' : '';
  const dark = resolveDark(opts);
  const blue = color ? fg(dark ? BLUE_RGB : BLUE_ON_LIGHT_RGB, accent256({ dark }), truecolor) : '';
  // The headline and the letter take the heading colour, white on dark and navy on light,
  // so they read against whichever ground the terminal has.
  const ink = color ? fg(dark ? WHITE_RGB : NAVY_RGB, dark ? WHITE_256 : NAVY_256, truecolor) : '';
  const reset = color ? RESET : '';

  // Registered, not TM: Align is a registered trademark. Version only: a graph label
  // ('local graph', 'personal cloud') cannot go here, because both callers print this
  // BEFORE they know which graph is in play, and guessing 'local' at a cloud user
  // implies their data stayed on the machine when it did not.
  const name = `${bold}Align®${reset} ${dim}v${opts.version}${reset}`;
  const [first, second] = [`${ink}${TAGLINE_LINES[0]}${reset}`, `${blue}${TAGLINE_LINES[1]}${reset}`];

  const columns = opts.columns || process.stdout.columns || 80;
  const textWidth = Math.max(`Align® v${opts.version}`.length, ...TAGLINE_LINES.map((l) => l.length));
  if (columns < LOGO[0].length + LOGO_GAP.length + textWidth) {
    return [`${blue}${MARK}${reset}  ${name}`, `${INDENT}${first}`, `${INDENT}${second}`].join('\n');
  }

  const beside = ['', name, first, second, ''];
  return LOGO.map((row, i) => {
    const text = beside[i];
    // No trailing blanks on the rows with nothing beside them.
    const art = text ? row : row.trimEnd();
    return `${i === LOGO_BAR ? blue : ink}${art}${reset}${text ? `${LOGO_GAP}${text}` : ''}`;
  }).join('\n');
}

/** One consistent intro chip for every command: navy on blue, or white on the deeper blue. */
export function commandIntro(label: string, opts: RenderOptions = {}): string {
  const color = resolveColor(opts);
  if (!color) return ` ${label} `;
  const truecolor = resolveTruecolor(opts);
  const paint = resolveDark(opts)
    ? `${bg(BLUE_RGB, BLUE_256, truecolor)}${fg(NAVY_RGB, NAVY_256, truecolor)}`
    : `${bg(BLUE_ON_LIGHT_RGB, BLUE_ON_LIGHT_256, truecolor)}${fg(WHITE_RGB, WHITE_256, truecolor)}`;
  return `${paint} ${label} ${RESET}`;
}

/**
 * Print the banner, but only when someone is actually looking at a terminal.
 *
 * Piped output (`align ask ... | jq`) and CI logs must stay clean, so this is a
 * no-op off a TTY rather than a plain-text banner.
 */
export function printBanner(opts: BannerOptions): boolean {
  if (!process.stdout.isTTY) return false;
  process.stdout.write(`${banner(opts)}\n`);
  return true;
}
