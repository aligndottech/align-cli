/** The private report of `align look-back`. It says "may go against": only a person can say it did. */
import type { CaseData } from './case-page.js';
import { CHOSEN } from './choose.js';
import type { Finding, LookBackResult, PrOutcome, PrStatus } from './run.js';

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const code = (s: string) => `\`${oneLine(s).replace(/`/g, "'")}\``;
const heading = (o: PrOutcome) => `PR #${o.pr.number} ${oneLine(o.pr.title)}`;

/** The findings in report order, each with the id its mark is read by. */
const numbered = (outcomes: readonly PrOutcome[]) =>
  outcomes.flatMap((o) => o.findings.map((f) => ({ o, f }))).map((x, i) => ({ ...x, id: `F${i + 1}` }));

/** What the one-page case is built from: counts and titles, never a changed line. */
export function toCaseData(result: LookBackResult, repo: string): CaseData {
  const { outcomes } = result;
  const merged = outcomes.map((o) => o.pr.mergedAt).sort();
  return {
    repo,
    looked: outcomes.length,
    from: merged[0] ?? '',
    to: merged[merged.length - 1] ?? '',
    couldNotCheck: outcomes.filter((o) => o.unchecked || o.status === 'not_reached').length,
    nothingToCompare: outcomes.filter((o) => o.status === 'no_match' || o.status === 'nothing_before').length,
    skipped: outcomes.filter((o) => o.status === 'dependency_bump' || o.status === 'generated_only').length,
    findings: numbered(outcomes).map(({ o, f, id }) => ({
      id,
      pr: o.pr.number,
      prTitle: oneLine(o.pr.title),
      mergedAt: o.pr.mergedAt,
      decisionTitle: oneLine(f.decision.title),
      decisionDate: f.decision.at,
      platform: f.decision.platform,
    })),
  };
}

function findingLines(o: PrOutcome, f: Finding, id: string): string[] {
  const d = f.decision;
  return [
    `### ${id} ${heading(o)}`,
    '',
    `- Pull request: ${o.pr.url} (merged ${o.pr.mergedAt.slice(0, 10)})`,
    `- What changed: ${f.file ? `${f.file}: ` : ''}${code(f.line)}`,
    `- May go against: ${oneLine(d.title)}`,
    `- Decided: ${d.at.slice(0, 10)}, from ${d.platform}: ${d.sourceUrl ?? 'no link recorded'}`,
    '- Someone must judge this.',
    '',
    `Mark ${id}: real / not real / not sure`,
    '',
  ];
}

export function renderLookBack(result: LookBackResult, opts: { repo: string }): string {
  const { outcomes } = result;
  const count = (s: PrStatus) => outcomes.filter((o) => o.status === s).length;
  const flagged = outcomes.filter((o) => o.findings.length);
  const unchecked = outcomes.filter((o) => o.unchecked);
  const notReached = outcomes.filter((o) => o.status === 'not_reached');
  const replaced = outcomes.flatMap((o) => (o.replaced ?? []).map((f) => ({ o, f })));
  const partRead = outcomes.filter((o) => o.skipped?.length);
  const out = [
    `# Align look back: ${opts.repo}`,
    '',
    `Each merged pull request was compared with the ${CHOSEN} closest decisions made before it merged. A finding is a model's question, not a verdict.`,
    '',
    `- Pull requests listed: ${outcomes.length}`,
    `- Findings to judge: ${flagged.reduce((n, o) => n + o.findings.length, 0)} (on ${flagged.length} pull request(s))`,
    '- Confirmed catches: 0 (nothing is a catch until a person judges it)',
    `- No finding on the decisions it was compared with: ${count('no_finding')}`,
    `- No related decision found, so the model was not asked: ${count('no_match')}`,
    `- Nothing decided before the merge: ${count('nothing_before')}`,
    `- Dependency bumps, not compared: ${count('dependency_bump')}`,
    `- Only lockfiles, generated or fixture files, not compared: ${count('generated_only')}`,
    `- Decisions a change says it replaces, not counted as findings: ${replaced.length}`,
    `- Could not check: ${unchecked.length} (wholly or in part)`,
    `- Not reached (spend limit or model failures): ${notReached.length}`,
    `- Model spend counted: $${result.spentUsd.toFixed(2)}, priced at $${result.price.in} in and $${result.price.out} out per million tokens`,
    '',
    '## Findings',
    '',
    'To judge a finding, edit its Mark line to say one of: real, not real, not sure. A line left as it is counts as not checked.',
    '',
    ...(flagged.length ? numbered(outcomes).flatMap(({ o, f, id }) => findingLines(o, f, id)) : ['None.', '']),
  ];
  if (replaced.length) {
    out.push('## This change replaced an older decision', '', ...replaced.map(({ o, f }) =>
      `- ${heading(o)}: replaced "${oneLine(f.decision.title)}" (${f.decision.at.slice(0, 10)}, ${f.decision.sourceUrl ?? 'no link recorded'})`), '');
  }
  if (partRead.length) {
    out.push('## Files not read (lockfiles, generated, vendored, fixtures)', '', ...partRead.map((o) => `- ${heading(o)}: ${oneLine(o.skipped!.join(', '))}`), '');
  }
  if (unchecked.length) out.push('## Could not check', '', ...unchecked.map((o) => `- ${heading(o)}: ${oneLine(o.unchecked!)}`), '');
  if (notReached.length) out.push('## Not reached', '', ...notReached.map((o) => `- ${heading(o)}`), '');
  out.push(
    '## Limits',
    '',
    '- Decision text is as stored today. A ticket, thread or document edited after its date may say more than it said then.',
    `- Only the ${CHOSEN} closest decisions were asked about for each change, so one further off can be missed.`,
    '- Lockfiles, generated, vendored and fixture files were not read. Only the start of a long decision was read.',
    '- A decision with no date in its source is never used.',
    "- A document marked superseded or deprecated today is left out, even for a change merged while it stood.",
    '',
  );
  return out.join('\n');
}
