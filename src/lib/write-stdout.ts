/** Writes to stdout and waits for a pipe to take it all, so a `process.exit` that follows cannot cut it short. */
export async function writeStdoutFully(text: string): Promise<void> {
  // `true` from write only means the buffer has room, so bytes still queued are waited for as well.
  // A reader that stopped early ends the wait too: an unheard EPIPE would reach the crash handler and change the exit code.
  await new Promise<void>((resolve) => {
    const done = () => resolve();
    process.stdout.once('error', done).once('close', done);
    if (process.stdout.write(text, done) && !process.stdout.writableLength) done();
  });
}
