import chalk, { type ChalkInstance } from 'chalk';
import { accent256, accentHex } from '../../brand.js';

/** The accent at the terminal's colour depth. */
function accent(): ChalkInstance {
  // 16 colours: chalk turns the lighter accent into bright white, so name a blue.
  if (chalk.level === 1) return chalk.blueBright;
  if (chalk.level === 2) return chalk.ansi256(accent256());
  return chalk.hex(accentHex());
}

/** Align's colours for the agent screen. Pure string styling, so cards stay testable as text. */
export const theme = {
  brand: (s: string): string => accent().bold(s),
  dim: (s: string): string => chalk.dim(s),
  title: (s: string): string => chalk.bold(s),
  warn: (s: string): string => chalk.yellow(s),
  link: (s: string): string => accent().underline(s),
  key: (s: string): string => accent()(s),
  error: (s: string): string => chalk.red(s),
};
