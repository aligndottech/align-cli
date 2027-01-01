// Preview the header as this terminal draws it.
// Run: npm run build && node scripts/logo-preview.mjs
Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
const { banner } = await import('../dist/lib/brand.js');
const { default: pkg } = await import('../package.json', { with: { type: 'json' } });
console.log(`\n${banner({ version: pkg.version, color: true })}\n`);
