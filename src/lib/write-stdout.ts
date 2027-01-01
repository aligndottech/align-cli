/** Writes to stdout and waits for a pipe to take it all, so a `process.exit` that follows cannot cut it short. */
export async function writeStdoutFully(text: string): Promise<void> {
  if (process.stdout.write(text)) return;
  await new Promise<void>((resolve) => process.stdout.once('drain', () => resolve()));
}
