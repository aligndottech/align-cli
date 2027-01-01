import chalk, { type ChalkInstance } from 'chalk';
import { BRAND } from '../../brand.js';

/** The accent; chalk fits it to the terminal's colour depth. */
const accent = (): ChalkInstance => chalk.hex(BRAND.blue);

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
