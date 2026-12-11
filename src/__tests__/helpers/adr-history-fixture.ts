/**
 * A git history shaped like a large product monolith, for `align adr`: a few hundred commits, nearly all with a
 * body that states some reason (so the importer keeps them), most of them routine (an enum migration, a route
 * removal, a dependency upgrade, a rename, an index, a translation, a flag removal), about forty repeats (cherry-picks,
 * a squash next to its original, a subject committed twice, revert pairs), and a handful of real architectural
 * decisions with a stated why. Built with one `git fast-import`, so a test pays for one process, not three hundred.
 *
 * Everything is deterministic: same input, same commits, same order.
 */
import { execFileSync } from 'node:child_process';

export interface FixtureCommit { subject: string; body: string; files: string[] }

/** The decisions an architecture board would want. Every one must survive the filter (the recall check). */
export const GENUINE: FixtureCommit[] = [
  {
    subject: 'Adopt RabbitMQ as the message bus for order events',
    body: 'Orders and Billing need asynchronous delivery. We considered Kafka, but chose RabbitMQ because we already run it for mail and our volume is small. The trade-off is that we give up long-term replay of events.',
    files: ['composer.json', 'composer.lock', 'config/packages/messenger.yaml', 'src/Orders/Event/OrderPlaced.php', 'src/Billing/Handler/OrderPlacedHandler.php'],
  },
  {
    subject: 'Split notifications out of the monolith into its own service',
    body: 'Notification sends block web workers during campaigns. We decided to move them into a separate service that reads from the queue, rather than adding more web workers, so that a slow mail provider cannot take the site down.',
    files: ['services/notifications/composer.json', 'services/notifications/src/Kernel.php', 'src/Notifications/NotificationSender.php', 'deploy/notifications.yaml', 'docker-compose.yml'],
  },
  {
    subject: 'Replace Doctrine ORM with plain DBAL queries in the reporting module',
    body: 'Report queries hydrate millions of entities and run out of memory. We evaluated read-only entities and partial objects; both still hydrate. Plain DBAL queries return arrays, at the cost of losing the entity mapping in this module only.',
    files: ['src/Reporting/Repository/ReportRepository.php', 'src/Reporting/Query/CampaignStatsQuery.php', 'src/Reporting/Query/ContactGrowthQuery.php', 'config/packages/doctrine.yaml'],
  },
  {
    subject: 'Dispatch domain events from the aggregate instead of the controller',
    body: 'Controllers dispatched events after save, so a second write path forgot to dispatch them. The aggregate now records its events and the repository dispatches them after flush, because the aggregate is the only place every change passes through.',
    files: ['src/Shared/Domain/AggregateRoot.php', 'src/Orders/Domain/Order.php', 'src/Contacts/Domain/Contact.php', 'src/Shared/Infrastructure/EventDispatchingRepository.php', 'src/Orders/Controller/OrderController.php'],
  },
  {
    subject: 'Move session storage from files to Redis',
    body: 'File sessions do not work once web nodes scale horizontally. We picked Redis over database sessions because Redis is already in the stack and handles expiry itself; the downside is that a Redis restart logs everyone out.',
    files: ['config/packages/framework.yaml', 'composer.json', 'deploy/redis.yaml', 'src/Security/SessionHandlerFactory.php'],
  },
  {
    subject: 'Introduce a read model for the campaign list',
    body: 'The campaign list joins seven tables and times out on large accounts. We chose a denormalised read model updated from domain events, rather than caching the query, so that the list stays correct without cache invalidation rules.',
    files: ['src/Campaigns/ReadModel/CampaignListProjection.php', 'src/Campaigns/ReadModel/CampaignListView.php', 'migrations/Version20261001120000.php', 'src/Campaigns/Controller/CampaignListController.php'],
  },
  {
    subject: 'Standardise on UUIDv7 for new primary keys',
    body: 'Auto-increment ids leak volumes and collide when we merge shards. We considered UUIDv4 but chose v7 because it is time ordered, so indexes stay compact. Existing tables keep their integer keys.',
    files: ['composer.json', 'src/Shared/Domain/Id.php', 'docs/conventions/ids.md', 'src/Orders/Domain/OrderId.php'],
  },
  {
    subject: 'Version the public API in the URL rather than in headers',
    body: 'Clients behind proxies strip custom headers, so header versioning broke integrations. Versioning in the path is visible in logs and caches correctly. The trade-off is duplicated routes while two versions are live.',
    files: ['config/routes/api.yaml', 'src/Api/V1/Controller/ContactController.php', 'src/Api/V2/Controller/ContactController.php', 'docs/api/versioning.md'],
  },
  {
    subject: 'Billing retries go through an outbox table',
    body: 'A crash between charging a card and saving the result double charged a customer. We decided to write each charge to an outbox table in the same transaction rather than retrying inline, so a retry can never run twice.',
    files: ['src/Billing/Outbox/OutboxWriter.php', 'src/Billing/Outbox/OutboxRelay.php', 'migrations/Version20261015090000.php', 'src/Billing/ChargeService.php'],
  },
  {
    subject: 'feat: render the editor with server components',
    body: 'The editor bundle reached 4 MB and the first paint took six seconds on slow devices. We chose server rendering over code splitting alone because splitting still shipped the whole editor to read-only viewers. The trade-off is a Node render tier we now operate.',
    files: ['frontend/package.json', 'frontend/src/editor/Editor.server.tsx', 'frontend/src/editor/Toolbar.client.tsx', 'deploy/render.yaml', 'src/Editor/Controller/EditorController.php'],
  },
];

const ENTITIES = ['Order', 'Campaign', 'Contact', 'Newsletter', 'Webinar', 'Invoice', 'Subscriber', 'Segment', 'Template', 'Automation', 'Form', 'LandingPage', 'Survey', 'Tag', 'Coupon', 'Workflow', 'Report', 'Account', 'Domain', 'Inbox', 'Funnel', 'Product', 'Payment', 'Popup', 'Chat', 'Course', 'Event', 'Sender', 'Widget', 'Upsell'];
const snake = (e: string) => e.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
const kebab = (e: string) => snake(e).replace(/_/g, '-');

/** Routine changes, each body stating a reason so the importer keeps it. These are what the report listed. */
function routine(e: string, i: number): FixtureCommit[] {
  const n = String(20260100000000 + i * 1000);
  return [
    { subject: `Migrate ${snake(e)} status column to enum`, body: `Use a native enum for ${snake(e)}.status because the varchar column accepted values the code never handles.`, files: [`migrations/Version${n}.php`, `src/${e}/Entity/${e}.php`] },
    { subject: `Remove the /${kebab(e)}/export route, it is no longer used`, body: `Nothing calls it since the new export page shipped, because analytics show zero requests in the last 90 days.`, files: [`src/${e}/Controller/${e}ExportController.php`, 'config/routes/legacy.yaml'] },
    { subject: `Use guzzle 7.9 in the ${snake(e)} webhook client`, body: 'Guzzle 7.8 is end of life, so the client moves to the supported release.', files: ['composer.json', 'composer.lock'] },
    { subject: `Rename ${e}Manager to ${e}Service, callers must use the new name`, body: `The class never managed state, so the old name misled readers because it suggested a stateful object.`, files: [`src/${e}/${e}Service.php`, `src/${e}/Controller/${e}Controller.php`] },
    { subject: `feat: add index on ${snake(e)}.created_at`, body: `Because the ${snake(e)} list sorts by created_at and the query was slow on large accounts.`, files: [`migrations/Version${Number(n) + 1}.php`] },
    { subject: `feat: add Polish translations for the ${snake(e)} form`, body: `Because the ${snake(e)} form is shown to Polish accounts and fell back to English.`, files: [`translations/${snake(e)}.pl.yaml`] },
    { subject: `Remove the ${snake(e)}_v2 feature flag, the new flow is always on`, body: `The rollout finished last month, so the flag only adds a dead branch.`, files: ['config/feature_flags.yaml', `src/${e}/Controller/${e}Controller.php`] },
  ];
}

/** Commits with no stated reason, which the importer itself leaves out. */
const NOISE: FixtureCommit[] = Array.from({ length: 30 }, (_, i) => ({ subject: `fix typo in ${snake(ENTITIES[i % ENTITIES.length]!)} template`, body: '', files: [`templates/${snake(ENTITIES[i % ENTITIES.length]!)}.html.twig`] }));

/** The whole history, oldest first: [commit, how it repeats an earlier one or null]. */
export function adrHistory(): FixtureCommit[] {
  const out: FixtureCommit[] = [];
  const routines = ENTITIES.flatMap((e, i) => routine(e, i)); // 210
  // Interleave: routine commits, with a genuine decision every ~20 and noise every ~7.
  let g = 0;
  let z = 0;
  routines.forEach((c, i) => {
    out.push(c);
    if (i % 21 === 10 && g < GENUINE.length) out.push(GENUINE[g++]!);
    if (i % 7 === 3 && z < NOISE.length) out.push(NOISE[z++]!);
  });
  while (g < GENUINE.length) out.push(GENUINE[g++]!);
  // Repeats. 15 cherry-picks onto a release branch (same subject, a cherry-pick trailer).
  for (let i = 0; i < 15; i += 1) {
    const c = routines[i * 13]!;
    out.push({ ...c, body: `${c.body}\n\n(cherry picked from commit ${String(i + 1).padStart(2, '0').repeat(20)})` });
  }
  // One real decision cherry-picked too: it must still be listed, once.
  out.push({ ...GENUINE[0]!, body: `${GENUINE[0]!.body}\n\n(cherry picked from commit ${'ab'.repeat(20)})` });
  // 10 squash merges next to the original commit: the PR number appended to the subject.
  for (let i = 0; i < 10; i += 1) {
    const c = routines[i * 17 + 5]!;
    out.push({ ...c, subject: `${c.subject} (#${4100 + i})` });
  }
  // 8 subjects committed twice with a trailing full stop or different case: the same change re-applied.
  for (let i = 0; i < 8; i += 1) {
    const c = routines[i * 19 + 2]!;
    out.push({ ...c, subject: i % 2 ? `${c.subject}.` : c.subject.toLowerCase() });
  }
  // 7 revert pairs: a routine change, then its revert.
  for (let i = 0; i < 7; i += 1) {
    const c = routines[i * 23 + 6]!;
    out.push({ ...c, subject: `Revert "${c.subject}"`, body: `This reverts the change because the rollout broke the ${i % 2 ? 'mobile' : 'web'} client.` });
  }
  return out;
}

/** The fast-import stream for `commits`, oldest first, one commit every six hours from 2026-06-01. */
function fastImportStream(commits: FixtureCommit[]): string {
  const start = Date.parse('2026-06-01T09:00:00Z') / 1000;
  const parts: string[] = [];
  commits.forEach((c, i) => {
    const when = start + i * 6 * 3600;
    const msg = c.body ? `${c.subject}\n\n${c.body}\n` : `${c.subject}\n`;
    parts.push('commit refs/heads/main', `mark :${i + 1}`, `author Dev Example <dev@example.com> ${when} +0000`, `committer Dev Example <dev@example.com> ${when} +0000`, `data ${Buffer.byteLength(msg)}`, msg);
    if (i > 0) parts.push(`from :${i}`);
    for (const f of c.files) { const content = `${f} @ ${i}\n`; parts.push(`M 100644 inline ${f}`, `data ${Buffer.byteLength(content)}`, content); }
    parts.push('');
  });
  return `${parts.join('\n')}\n`;
}

/** Create the fixture repo in `dir` (an empty directory) with a github remote, and return how many commits it holds. */
export function buildAdrHistoryRepo(dir: string): number {
  const commits = adrHistory();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, input: fastImportStream(commits) });
  git('reset', '-q', '--hard', 'main');
  git('remote', 'add', 'origin', 'https://github.com/example-org/monolith.git');
  return commits.length;
}

/** The rows a git import of `dir` stores, in the shape `align adr` reads (title cut at 80, as the graph keeps it). */
export async function importedRows(dir: string): Promise<Array<{ title: string; summary: string; platform: string; source_url: string; created_at?: string }>> {
  const { getCommitHistoryDetailed } = await import('../../lib/git.js');
  const { gitImportItems } = await import('../../lib/fetchers/git.js');
  const h = await getCommitHistoryDetailed({ cwd: dir, limit: 5000 });
  const { items } = gitImportItems(h.commits, 'https://github.com/example-org/monolith.git', { mode: 'cloud' } as never);
  return items.map((i) => ({ title: (i.title ?? '').slice(0, 80), summary: i.raw_text, platform: i.platform ?? 'git', source_url: i.source_url ?? '', ...(i.created_at ? { created_at: i.created_at } : {}) }));
}
