/**
 * Some pseudo-terminals (`script`, some task runners) report a width of 0. The spinner divides by the width to
 * count the lines it must clear, so at 0 it never returns and the command hangs. Import before anything draws.
 */
export function giveZeroWidthAWidth(stream: { isTTY?: boolean; columns?: number; on?(event: 'resize', listener: () => void): unknown }): void {
  if (!stream.isTTY) return;
  const apply = (): void => {
    if (stream.columns === 0) stream.columns = 80;
  };
  apply();
  // A resize re-reads the size, so the 0 comes back. This listener is the first one, ahead of whatever redraws.
  stream.on?.('resize', apply);
}

giveZeroWidthAWidth(process.stdout);
giveZeroWidthAWidth(process.stderr);
