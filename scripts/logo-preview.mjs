// Preview the header in real colour, for both backgrounds and a narrow terminal.
// Run: npm run build && node scripts/logo-preview.mjs
Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
process.env.COLORTERM = process.env.COLORTERM || 'truecolor';
const { banner } = await import('../dist/lib/brand.js');
const { default: pkg } = await import('../package.json', { with: { type: 'json' } });
const show = (label, opts) => {
  console.log(`\n\x1b[1m  ${label}\x1b[0m\n`);
  console.log(banner({ version: pkg.version, color: true, truecolor: true, ...opts }));
};
show('dark terminal', { dark: true });
show('light terminal', { dark: false });
show('narrow terminal (36 columns)', { dark: true, columns: 36 });
console.log('');
