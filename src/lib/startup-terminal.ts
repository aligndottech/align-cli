/**
 * Some pseudo-terminals (`script`, some task runners) report a width of 0. The spinner divides by the width to
 * count the lines it must clear, so at 0 it never returns and the command hangs. Import before anything draws.
 */
export function giveZeroWidthAWidth(stream: { isTTY?: boolean; columns?: number }): void {
  if (stream.isTTY && stream.columns === 0) stream.columns = 80;
}

giveZeroWidthAWidth(process.stdout);
giveZeroWidthAWidth(process.stderr);
