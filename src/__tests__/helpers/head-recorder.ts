/** A process that records one repository's import head at an agreed instant. Run by local-refresh.test.ts. */
import { recordImportedHead } from '../../lib/import-head.js';

const [store, cwd, barrier] = process.argv.slice(2) as [string, string, string];
// Resolve the repository first, so every racer reaches the write together.
await import('node:child_process').then(({ execFileSync }) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd }));
while (Date.now() < Number(barrier)) { /* spin until everyone is ready */ }
await recordImportedHead(cwd, { store });
