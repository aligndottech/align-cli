// Child for star-pty.test.ts: asks one question on the controlling terminal and prints what ttyConfirm answered.
// argv[2] is an optional time limit in ms.
import { ttyConfirm } from '../../lib/share/tty.js';

void (async () => {
  const ms = Number(process.argv[2]);
  const r = await ttyConfirm('shown line', 'Q?', undefined, Number.isFinite(ms) && ms > 0 ? { timeoutMs: ms } : {});
  console.log(`RESULT:${JSON.stringify(r)}`);
})();
