// The job summary line for a result whose status is `aligned`. Reads the result JSON on stdin.
// `aligned` is not always a clean pass: a rule may ask (possible_clash), or only a set value was judged (deterministic).
let s = '';
process.stdin.on('data', (d) => { s += d; }).on('end', () => {
  let r;
  try {
    r = JSON.parse(s);
  } catch {
    console.log('The result could not be read. This is not a pass.');
    return;
  }
  if (Array.isArray(r.possible_clash) && r.possible_clash.length > 0) {
    const yes = ['allow_once', 'not_a_conflict'].includes(r.ownerVerdict?.verdict);
    console.log('ownerVerdict' in r && !yes
      ? "**Ask: a rule may be broken.** The owner's answer does not allow this. Do not do this."
      : '**Ask: a rule may be broken.** The result below names it. It does not fail the check.');
  } else if (r.deterministic === true) {
    console.log('Not checked: a set value matched. No other rule was judged, so another rule may apply.');
  } else {
    console.log('No conflicts with recorded decisions.');
  }
});
