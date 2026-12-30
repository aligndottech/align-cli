// Preview the header in real colour, for both backgrounds. Run: npm run build && node scripts/logo-preview.mjs
Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
process.env.COLORTERM = process.env.COLORTERM || 'truecolor';
const { banner } = await import('../dist/lib/brand.js');
for (const dark of [true, false]) {
  console.log(`\n\x1b[1m  ${dark ? 'dark' : 'light'} terminal\x1b[0m\n`);
  console.log(banner({ version: '0.25.0', color: true, truecolor: true, dark }));
}
console.log('');
