// The job summary line for a result whose status is `aligned` or `unknown`. Reads the result JSON on stdin.
// `aligned` is not always a clean pass: a rule may ask (possible_clash), only a set value was judged (deterministic),
// or nothing was (adjudicated false). A rule can also ask inside an `unknown`.
let s = '';
process.stdin.on('data', (d) => { s += d; }).on('end', () => {
  let r;
  try {
    r = JSON.parse(s);
  } catch {
    console.log('The result could not be read. This is not a pass.');
    return;
  }
  const unknown = r.status === 'unknown';
  const refused = 'ownerVerdict' in r && !['allow_once', 'not_a_conflict'].includes(r.ownerVerdict?.verdict);
  if (refused || (Array.isArray(r.possible_clash) && r.possible_clash.length > 0)) {
    const rest = unknown ? 'Could not complete the check. This is not a pass.' : 'It does not fail the check.';
    console.log(refused
      ? `**Ask: a rule may be broken.** The owner's answer does not allow this. Do not do this.${unknown ? ` ${rest}` : ''}`
      : `**Ask: a rule may be broken.** The result below names it. ${rest}`);
  } else if (unknown) {
    console.log('Could not complete the check. This is not a pass.');
  } else if (r.deterministic === true) {
    console.log('Not checked: a set value matched. No other rule was judged, so another rule may apply.');
  } else if (r.adjudicated === false) {
    console.log(`Not checked: ${String(r.message || 'nothing was judged.').replace(/\s+/g, ' ')}`);
  } else {
    console.log('No conflicts with recorded decisions.');
  }
});
