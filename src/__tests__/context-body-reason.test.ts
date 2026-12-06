/**
 * A commit is judged as a decision from its subject AND its body, in any language. Reported 24-25 Nov 2026: on a Spanish
 * repo, 7 of 13 commits holding a gotcha's reason were fix/docs, 5 were feat whose subject says what changed, so the
 * English-word subject gate dropped all of them; on yegor256/takes the file listed 14 titles and no reason.
 *
 * Test List:
 * 1. a fix/docs/scoped commit whose body is prose in Spanish is kept, and its reason is printed (two commits)
 * 2. a feat whose subject says what changed is kept when its body gives the reason (Spanish and English)
 * 3. an English fix whose body states why (a causal clause, or a choice) is kept; one that only describes the bug is not
 * 4. a body with nothing beyond the subject (a trailer, "Fixes #N", an echo, a merge line) keeps nothing
 * 5. the existing filters hold with a long body: dependency bump, revert, test/ci/chore
 * 6. the reason is printed under the decision in the file, in the author's words
 */
import { describe, expect, it } from 'vitest';
import { decisionShapedRows, selectForFile } from '../lib/context-from-graph.js';
import { renderDecisionsFile } from '../lib/decisions-context.js';

const META = '\n\nAuthor: Ada\n\nDate: 2026-11-01T10:00:00+01:00\n\nURL: git://commit/';
let n = 0;
// The stored row, as the git importer writes it: the whole subject, a blank line, the body, then Author/Date/URL.
const commit = (subject: string, body = '') => {
  n += 1;
  return { title: subject.slice(0, 80), platform: 'git', summary: `${subject}${body ? `\n\n${body}` : ''}${META}${n}`, source_url: `https://github.com/o/r/commit/${n}` };
};
const titles = (rows: Array<{ title: string; platform?: string }>) => decisionShapedRows(rows as never[]).map((r) => r.title);

describe('a body in Spanish states the reason', () => {
  it.each([
    ['fix(auth): corregir el refresco del token', 'El token se refrescaba dos veces porque el cliente móvil reintenta sin esperar y eso bloqueaba las sesiones.'],
    ['docs(gotchas): escalar 3 gotchas de SPEC-67', 'Se promueven a la lista fija para que el agente los vea en cada sesión, ya que repetía el mismo error cada semana.'],
  ])('keeps %s', (subject, body) => {
    expect(titles([commit(subject, body)])).toEqual([subject]);
  });

  it('a feat whose subject says what changed is kept when the body gives the reason', () => {
    const subject = 'feat: añadir caché de sesiones';
    expect(titles([commit(subject, 'Guardamos la sesión en memoria durante cinco minutos para no ir a la base de datos en cada petición del panel.')])).toEqual([subject]);
  });
});

describe('English bodies need the reason to be stated, not just present', () => {
  it('keeps an English feat whose subject says what changed when the body says why', () => {
    const subject = 'feat: add session cache';
    expect(titles([commit(subject, 'We keep the session in memory for five minutes because the dashboard polls every second.')])).toEqual([subject]);
  });

  it('keeps an English fix whose body states a choice', () => {
    const subject = 'fix(parser): reject empty names';
    expect(titles([commit(subject, 'We return 400 instead of 500 because clients retry on a 500 and flood the server.')])).toEqual([subject]);
  });

  it('leaves out an English fix whose body only describes the bug', () => {
    expect(titles([commit('fix(parser): handle empty header list', 'The parser threw a NullPointerException when the header list was empty and the request had no body at all.')])).toEqual([]);
  });
});

describe('a body that adds nothing keeps nothing', () => {
  it.each([
    ['fix: corregir el refresco del token', 'Fixes #123'],
    ['docs(gotchas): escalar gotchas', 'Signed-off-by: Ada <ada@x.dev>\nCo-authored-by: Bo <bo@x.dev>'],
    ['fix(auth): corregir el refresco del token', 'fix(auth): corregir el refresco del token'],
    ['fix: corregir el refresco del token', ''],
    ['fix: corregir el refresco del token', 'Merge pull request #12 from a/b'],
    ['fix: replace File.new* into new cactoos primitives', 'Relates: #894\n\nBy Arsen Galiev, Innopolis University student (a.galiev@innopolis.university), COOP course 2025.'],
    ['fix: corregir el refresco del token', 'Merge PR #1621: fix: corregir el refresco del token'],
  ])('drops %s with body %j', (subject, body) => {
    expect(titles([commit(subject, body)])).toEqual([]);
  });
});

describe('an issue-number prefix does not hide a bump or a fix', () => {
  const body = 'We moved the lints package forward because the new release is the only one that the build can resolve today.';
  it.each([
    '#10073: bump lints from 0.5.0 to 0.6.0 (eo#10074)',
    'chore(#10073): bump lints from 0.5.0 to 0.6.0',
    'bug(#10058): bump the parser from 1.2 to 1.3',
  ])('drops %s', (subject) => {
    expect(titles([commit(subject, body)])).toEqual([]);
  });

  it.each([
    ['#10066: name every scope filler x', 'We name the filler because the old name collided with the closed-object test and broke the dealpha pass.'],
    ['bug(#10058): name the argument of T message', 'The message printed the wrong argument because the lookup used the position and not the name of the parameter.'],
    ['fix(#9858): preserve long tuple diagnostic', 'The diagnostic was cut so that users saw only the first element of the tuple and never the rest of it.'],
  ])('leaves out the cause-only fix %s', (subject, b) => {
    expect(titles([commit(subject, b)])).toEqual([]);
  });

  it.each([
    ['#10066: stop rewriting closed objects', 'We rewrite them lazily rather than eagerly because the eager pass doubled the compile time on large programs.'],
    ['fix(#9858): keep the tuple diagnostic whole', 'We decided to print every element, since a partial list hides the failing one from the reader of the log.'],
  ])('keeps the fix %s whose body states a choice', (subject, b) => {
    expect(titles([commit(subject, b)])).toEqual([subject]);
  });
});

describe('a fix is not a choice because its code says "instead of"', () => {
  it('leaves out a squashed fix whose sub-commit prose swaps one call for another', () => {
    const subject = '#10064: name the voids of every tuple callback (#10065)';
    const body = '* #10064: name eq of every data object\n\ntuple.eq takes b like the eq of bytes and number, printf asks the bytes datum for as-bool instead of arg, so dealpha names them.';
    expect(titles([commit(subject, body)])).toEqual([]);
  });

  it('prints the sentence that holds the choice, not a neighbour', () => {
    const subject = 'fix(#9858): keep the tuple diagnostic whole';
    const body = 'The old text was cut at the first element. We decided to print every element, since a partial list hides the failing one.';
    expect(selectForFile([commit(subject, body)], 30).decisions[0]!.reason).toMatch(/^We decided to print every element/);
  });

  it('never prints a session trailer as the reason', () => {
    const body = 'Claude-Session: https://claude.ai/code/session_01KxxhHGabeLVtGno9KWZJ4D\n\nSe cambia la tubería porque el equipo decidió dejar de usar la versión anterior que nadie mantiene.';
    const reason = selectForFile([commit('Use pipes instead of sockets', body)], 30).decisions[0]!.reason;
    expect(reason).toMatch(/^Se cambia la tubería/);
  });
});

describe('the file ranks a stated reason first, then subject-word decisions, then recency', () => {
  it('lists a newer body-stated choice before an older subject-word decision that gives no reason', () => {
    const old = { ...commit('Use https instead of http for the maven repository'), decided_at: '2020-01-01T00:00:00Z' };
    const fresh = { ...commit('feat: add session cache', 'We keep the session in memory for five minutes because the dashboard polls every second.'), decided_at: '2026-11-01T00:00:00Z' };
    const { decisions } = selectForFile([fresh, old] as never[], 30);
    expect(decisions.map((d) => d.title)).toEqual(['add session cache', 'Use https instead of http for the maven repository']);
  });
});

describe('merge commits, English reverts and Chinese', () => {
  it.each([
    ['Merge pull request #1 from a/b', 'We must always prefer the cache because the database is slow under load for us.'],
    ['Merge branch main into feature', 'We must always prefer the cache because the database is slow under load for us.'],
    ['revert: use the cache', 'We must always prefer the cache because the database is slow under load for us.'],
  ])('drops %s', (subject, body) => {
    expect(titles([commit(subject, body)])).toEqual([]);
  });

  it('keeps a Chinese body: no spaces between words, so characters are counted', () => {
    const subject = 'fix: 修复会话刷新';
    expect(titles([commit(subject, '因为客户端会重复发送请求，所以我们改为在服务端去重，避免会话被锁定。')])).toEqual([subject]);
  });
});

describe('the existing filters hold when a body is present', () => {
  const body = 'Se cambia porque el equipo decidió dejar de usar la versión anterior ya que nadie la mantiene desde hace años.';
  it.each([
    'Bump lodash from 4.17.20 to 4.17.21',
    'chore(deps): update dependency vite to v6.0.1',
    'Revert "fix(auth): corregir el refresco del token"',
    'test: ampliar la cobertura de TkMeasured',
    'ci: cachear las dependencias del pipeline',
    'chore: limpiar el directorio de scripts',
  ])('still drops %s', (subject) => {
    expect(titles([commit(subject, body)])).toEqual([]);
  });

  it('still drops a dependency bump whose body is release notes', () => {
    expect(titles([commit('Update lodash to 4.17.21', 'Bumps lodash from 4.17.20 to 4.17.21.\nRelease notes\nSourced from lodash releases.\nThis fixes several issues in the object helpers.')])).toEqual([]);
  });

  it('drops a plain-subject commit whose body is a dependency release note', () => {
    expect(titles([commit('Modernise the XML stack', 'Bumps xml-apis from 1.4.01 to 1.4.02.\nThe release notes say callers must now pass a charset to every parser they build.')])).toEqual([]);
  });

  it('keeps a subject-only decision and a chat row as before', () => {
    const chat = { title: 'We pick Postgres', platform: 'slack' };
    expect(titles([commit('Use https instead of http for the maven repository'), chat])).toEqual(['Use https instead of http for the maven repository', 'We pick Postgres']);
  });
});

describe('the file prints the stated reason under the decision', () => {
  it('prints the author\'s own words for a Spanish body, and a causal clause for an English one', () => {
    const es = commit('docs(gotchas): escalar 3 gotchas de SPEC-67', 'Se promueven a la lista fija para que el agente los vea en cada sesión, ya que repetía el mismo error.');
    const en = commit('feat: add session cache', 'We keep the session in memory for five minutes because the dashboard polls every second.');
    const { decisions } = selectForFile([es, en], 30);
    expect(decisions.map((d) => d.reason)).toEqual([
      expect.stringContaining('Se promueven a la lista fija'),
      expect.stringContaining('because the dashboard polls every second'),
    ]);
    const file = renderDecisionsFile(decisions, { leftOut: 0 });
    expect(file).toMatch(/\n {2}Why: Se promueven a la lista fija/);
    expect(file).toMatch(/\n {2}Why: .*because the dashboard polls/);
  });

  it('caps a long Spanish reason at a word boundary', () => {
    const body = `${'Se promueve a la lista fija porque el agente repetía el mismo error cada semana en distintas sesiones y proyectos '.repeat(4)}`;
    const reason = selectForFile([commit('docs: escalar gotchas del proyecto', body)], 30).decisions[0]!.reason!;
    expect(reason.length).toBeLessThanOrEqual(183);
    expect(reason.endsWith('...')).toBe(true);
  });
});

describe('review round: what counts as an echo, a word, a block, a merge', () => {
  it('keeps a Chinese explanation under a Chinese subject (the echo test must not erase non-ASCII)', () => {
    const subject = '修复刷新';
    expect(titles([commit(subject, '因为客户端会重复发送请求，所以我们改为在服务端去重，避免会话被锁定。')])).toEqual([subject]);
  });

  it('counts a Chinese bullet by character, so it is prose', () => {
    const subject = 'fix: 修复会话刷新';
    expect(titles([commit(subject, '- 因为客户端会重复发送请求，所以我们改为在服务端去重，避免会话被锁定。')])).toEqual([subject]);
  });

  it('keeps an explanation that contains the subject words', () => {
    const subject = 'Cache sessions';
    expect(titles([commit(subject, 'We decided to cache sessions because the database cannot handle repeated requests.')])).toEqual([subject]);
  });

  it('keeps a body whose first line states the choice and starts with the title', () => {
    const row = { title: 'Add cache', platform: 'git', summary: 'Add cache rather than querying the database on each request of the dashboard.', source_url: 'https://github.com/o/r/commit/99' };
    expect(titles([row])).toEqual(['Add cache']);
  });

  it('still drops a body that only repeats the subject', () => {
    expect(titles([commit('Add cache for the session store', 'Add cache for the session store')])).toEqual([]);
  });

  it('does not take a fenced block or an HTML comment for prose', () => {
    const fenced = '```\nWe must always prefer the cache for the current session.\n```';
    const hidden = '<!-- We must always prefer the cache for the current session. -->';
    expect(titles([commit('feat: tune the session store', fenced), commit('feat: tune the session store again', hidden)])).toEqual([]);
  });

  it('keeps prose that sits outside a fenced block', () => {
    const subject = 'Tune the session store';
    expect(titles([commit(subject, '```\ncode here\n```\n\nWe decided to keep sessions in memory because the dashboard polls every second.')])).toEqual([subject]);
  });

  it('drops a merge commit even when its subject holds a decision word', () => {
    expect(titles([commit("Merge branch 'policy' into main")])).toEqual([]);
  });
});

/**
 * GitHub's squash merge writes the PR's own commit list as the body: a `* ` bullet per sub-commit subject, with that
 * sub-commit's own body lines between them, often with CRLF line ends. Measured 6 Dec 2026 on sindresorhus/ky and
 * fastify/fastify (`align up --out DECISIONS.md`, no key): 13 of 35 printed reasons were a line of that list, such as
 * "Why: Fix lint issues". Those sub-commit lines are thin in English function words, so the structural path for
 * non-English prose took them as prose. In a squash body only a causal or a choice sentence is a reason.
 */
describe('a squash-merge body is a commit list, not a reason', () => {
  const crlf = (s: string) => s.replace(/\n/g, '\r\n');

  it.each([
    // sindresorhus/ky 2376cf2: the plain line between bullets is a sub-commit body
    ['Fix signal handling for Request objects (#613)', crlf('* Fix signal handling for Request objects\n\nFix lint issues\n\n* Simplify signal handling\n\n* Fix lint error\n\n* Add a test for aborting via a Request object\n\n---------')],
    // sindresorhus/ky 55b2535: an 8-word bullet passes the bullet word floor
    ['Fix retries for requests with a body (#231)', crlf('* Fix retries by cloning request before using it\n\nFixes #217\n\n* Add test for reusing body on retry\n\n* Fix request counter assertion')],
    // fastify/fastify a4fe041: trailers between bullets, and a docs subject
    ['docs(security): add security escalation policy (#6315)', '* docs: add security escalation policy\n\nSigned-off-by: Ada <ada@x.dev>\n\n* Update SECURITY.md\n\nCo-authored-by: Bo <bo@x.dev>\n\n* chore: relocate text\n\n* Update SECURITY.md'],
  ])('prints no reason for %s', (subject, body) => {
    // Read the file the user sees: whether the row is listed as a change or left out, no line of the list is a "Why".
    const { decisions, leftOut } = selectForFile([commit(subject, body)], 30);
    expect(renderDecisionsFile(decisions, { leftOut })).not.toContain('Why:');
  });

  it('prints no reason for a feat whose squash list holds a sub-commit subject', () => {
    // fastify/fastify 7b11fc3: a feat does not need a choice, so it fell through to the structural path too
    const subject = 'feat: emit diagnostics_channel events upon routing request (#5252)';
    const body = '* feat: emit diagnostics_channel events upon routing request\n\n* update dc-polyfill to fix a hang in c8 lib\n\n* add types for the new channel';
    const { decisions, leftOut } = selectForFile([commit(subject, body)], 30);
    expect(renderDecisionsFile(decisions, { leftOut })).not.toContain('Why:');
  });

  it('prints no reason for an English squash list whose sub-commit line only uses a decision word', () => {
    // English enough for the English path: there the decision-word fallback would print the sub-commit line.
    const subject = 'feat: add the session cache (#12)';
    const body = '* feat: add the session cache\n\n* always read the pool size from the config file and not from the env var\n\n* update the docs for the cache';
    const { decisions, leftOut } = selectForFile([commit(subject, body)], 30);
    expect(renderDecisionsFile(decisions, { leftOut })).not.toContain('Why:');
  });

  it('still prints a causal sentence a sub-commit body states', () => {
    // Positive control: the squash rule removes the weak paths only, so a stated "because" in the list still counts.
    const subject = 'feat: add session cache (#12)';
    const body = '* feat: add session cache\n\nWe keep the session in memory for five minutes because the dashboard polls every second.\n\n* fix lint';
    expect(selectForFile([commit(subject, body)], 30).decisions[0]!.reason).toMatch(/because the dashboard polls every second/);
  });

  it('still trusts a single non-English bullet, which is not a squash list', () => {
    const subject = 'fix: 修复会话锁定';
    expect(titles([commit(subject, '- 因为客户端会重复发送请求，所以我们改为在服务端去重，避免会话被锁定。')])).toEqual([subject]);
  });
});

/**
 * Short technical English carries few English function words, so "not shown to be English" let it through the
 * structural path that exists for other languages. Measured 6 Dec 2026 on fastify/fastify: once the squash lines were
 * gone, the freed slots filled with "Why: See", "Why: chore: bump tiny-lru to 10.0.0" and a bare link. Structure is
 * trusted only when the prose shows another language: a non-Latin script, or that language's own function words.
 */
describe('short English prose is not taken for another language', () => {
  it.each([
    ['fix: tiny-lru usage (#4391)', 'chore: bump tiny-lru to 10.0.0\n\nrefactor: more explicit check'],
    ['docs: Update Ecosystem.md (#3766)', 'Add love-lena/fastify-mqtt to community ecosystem page'],
    ['docs: include casbin plugins (#2676)', 'include fastify-casbin and fastify-casbin-rest plugins'],
    ['forward error to reply.send() instead of done() onRequest and preHandler (#2596)', 'update lifecycle: onRequest and preHandler return custom error code\n\nCo-authored-by: Jack <jack@x.dev>'],
  ])('prints no reason for %s', (subject, body) => {
    const { decisions, leftOut } = selectForFile([commit(subject, body)], 30);
    expect(renderDecisionsFile(decisions, { leftOut })).not.toContain('Why:');
  });

  it.each([
    // fastify/fastify 180be34, a7f281e, 288903a: "github.com" holds "com", a Portuguese word, once per link
    ['Fix lru require for webpack builds (#2918)', 'See\n\nhttps://github.com/fastify/fastify/issues/2356#issuecomment-675202766\nhttps://github.com/fastify/fastify/discussions/2907'],
    ['Start loading the plugins only when calling .ready, .inject or .listen', 'Fixes https://github.com/fastify/fastify/issues/491\nFixes https://github.com/fastify/fastify/pull/560'],
    ['fix responseTime regression (#827)', 'Introduced in https://github.com/fastify/fastify/pull/776\n\nFixes https://github.com/fastify/fastify/issues/826'],
  ])('does not count the words inside a link or a file name: %s', (subject, body) => {
    const { decisions, leftOut } = selectForFile([commit(subject, body)], 30);
    expect(renderDecisionsFile(decisions, { leftOut })).not.toContain('Why:');
  });

  it('reads English that names "es modules" as English, since its English words outnumber the borrowed ones', () => {
    const { decisions, leftOut } = selectForFile([commit('fix: build output (#1)', 'Move the build to es modules and keep the cjs output, as the es build is what the bundler reads.')], 30);
    expect(renderDecisionsFile(decisions, { leftOut })).not.toContain('Why:');
  });

  it.each([
    ['de', 'fix: Sitzungscache leeren', 'Der Cache wird beim Abmelden geleert, weil sonst die alte Sitzung für den nächsten Nutzer sichtbar bleibt.'],
    ['fr', 'fix: vider le cache de session', 'Le cache est vidé à la déconnexion pour que la session précédente ne reste pas visible avec le prochain compte.'],
    ['pt', 'fix: limpar o cache da sessão', 'O cache é limpo no logout porque a sessão anterior ficava visível para o próximo usuário com uma conta nova.'],
    ['it', 'fix: svuotare la cache della sessione', 'La cache viene svuotata al logout perché la sessione precedente restava visibile al prossimo utente che entra.'],
    ['nl', 'fix: sessiecache legen', 'De cache wordt bij het uitloggen geleegd omdat de vorige sessie anders zichtbaar blijft voor een volgende gebruiker.'],
  ])('still prints the author\'s words for a %s body', (_lang, subject, body) => {
    const reason = selectForFile([commit(subject, body)], 30).decisions[0]?.reason;
    expect(reason).toBe(body);
  });
});

/**
 * Review round, 6 Dec 2026. A language word list cannot be the gate: it is never complete, and a body outside it
 * would silently lose its reason. So any prose that does not read as English keeps the structural path, as before, and
 * the list only vetoes reading a body as English. Links and dotted names are neither words nor prose.
 */
describe('a body in a language no word list names still keeps its reason', () => {
  it.each([
    ['de', 'fix: Absturz beim Öffnen beheben', 'Behebt den Absturz beim Öffnen leerer Dateien unter Windows und Linux'],
    ['pt', 'fix: erro de leitura', 'Corrige o erro de leitura de arquivos grandes em discos lentos de rede local'],
    ['sv', 'fix: krasch vid tomma filer', 'Rättar kraschen vid öppning av tomma filer på Windows och Linux i alla versioner'],
    ['tr', 'fix: boş dosya çökmesi', 'Windows ve Linux üzerinde boş dosyalar açılırken oluşan çökmeyi düzeltir ve kayıt ekler'],
    ['id', 'fix: crash berkas kosong', 'Memperbaiki crash saat membuka berkas kosong di Windows dan Linux untuk semua pengguna'],
  ])('prints the %s body', (_lang, subject, body) => {
    expect(selectForFile([commit(subject, body)], 30).decisions[0]?.reason).toBe(body);
  });

  it('keeps a Dutch body whose one "English" word is the Dutch "we"', () => {
    const body = 'Nu lezen we de grootte van de pool uit het configuratiebestand in elke omgeving';
    expect(selectForFile([commit('fix: poolgrootte uit configuratie', body)], 30).decisions[0]?.reason).toBe(body);
  });

  it('judges the script without links: a Chinese reason quoting a little English beside a long link', () => {
    // The link's letters would make the raw text "mostly English", and "the" and "is" would then read it as English.
    const link = `https://github.com/aligndottech/align-cli/issues/12345/comments/${'abcdefghijklmnopqrstuvwxyz'.repeat(4)}`;
    const body = `因为客户端会重复发送请求，所以我们改为在服务端去重，避免会话被锁定。the cache is per user. ${link}`;
    expect(selectForFile([commit('fix: 修复会话锁定', body)], 30).decisions[0]?.reason).toMatch(/^因为客户端/);
  });

  it('keeps a Chinese reason whose body also carries a long link', () => {
    const body = '因为客户端会重复发送请求，所以我们改为在服务端去重，避免会话被锁定。详见 https://github.com/o/r/issues/12345/comments/987654321';
    expect(selectForFile([commit('fix: 修复会话锁定', body)], 30).decisions[0]?.reason).toMatch(/^因为客户端/);
  });
});

describe('links, file names and version tokens are not prose', () => {
  it.each([
    ['a Chinese pointer to two links', 'fix: 修复会话锁定', '详见 https://github.com/fastify/fastify/issues/12345/comments/987654321 和 https://example.com/very/long/path/to/discussion'],
    ['a list of file names', 'fix: route defaults (#1)', 'Update docs/Reference/Server.md lib/route.js fastify.js package.json test/types/instance.test-d.ts'],
    // One English word ("to"), so only keeping "ES6" whole stops "es" from vetoing it as Spanish.
    ['ES6, which holds no Spanish', 'fix: build output (#2)', 'Move build output to ES6 modules in node specific paths for older runtimes'],
  ])('prints no reason for %s', (_name, subject, body) => {
    const { decisions, leftOut } = selectForFile([commit(subject, body)], 30);
    expect(renderDecisionsFile(decisions, { leftOut })).not.toContain('Why:');
  });
});

describe('what counts as a squash list', () => {
  it('a single "* " bullet is not a squash list', () => {
    const subject = 'fix: 修复会话锁定';
    expect(titles([commit(subject, '* 因为客户端会重复发送请求，所以我们改为在服务端去重，避免会话被锁定。')])).toEqual([subject]);
  });

  it('a Spanish squash list of sub-commit subjects prints no reason', () => {
    const body = '* corregir el refresco del token en el cliente\n\n* añadir una prueba para el refresco del token';
    const { decisions, leftOut } = selectForFile([commit('fix: corregir el refresco del token (#3)', body)], 30);
    expect(renderDecisionsFile(decisions, { leftOut })).not.toContain('Why:');
  });

  it('horizontal rules written as "* * *" are not squash items', () => {
    const body = 'Behebt den Absturz beim Öffnen leerer Dateien unter Windows und Linux\n\n* * *\n\n* * *';
    expect(selectForFile([commit('fix: Absturz beim Öffnen beheben', body)], 30).decisions[0]?.reason).toMatch(/^Behebt den Absturz/);
  });

  it('a chat message with a "* " list is not a commit, so it is never a squash list', () => {
    // Spanish, so it reaches the structural path a squash list skips.
    const chat = { title: 'Usamos Postgres', platform: 'slack', summary: 'Usamos Postgres\n\n* siempre usamos postgres en producción y en staging\n\n* nunca usamos sqlite fuera de las pruebas', source_url: 'https://x.slack.com/archives/C1/p1' };
    expect(selectForFile([chat] as never[], 30).decisions[0]?.reason).toMatch(/siempre usamos postgres/);
  });
});

/**
 * English sub-commit lines can hold no English function word at all ("1. revised L28 2. removed duplicated code").
 * They do open with an English commit verb, which no body in another language does ("Behebt", "Corrige", "Rättar").
 * Measured 6 Dec 2026: these came back as reasons on fastify and flask when the word list stopped being the gate.
 */
describe('a paragraph that opens with an English commit verb is English', () => {
  it.each([
    ['Update Logging.md (#1292)', '1. revised L28\n2. removed duplicated code (L55)'],
    ['Update Ecosystem.md (#1191)', 'add `fastify-oas` plugin - an OpenAPI 3.0+ documentation generator. add `fastify-metrics` plugin - Prometheus metrics exporter.'],
    ['update tested python versions', 'test 3.11 final test 3.12 dev update for tox 4'],
    ['Update docs/patterns/deferredcallbacks.rst', 'fix example code in Deferred Callback docs: don\'t set response upon executing callback'],
    ['[pre-commit.ci] pre-commit autoupdate', 'updates:\n- [github.com/asottile/pyupgrade: v3.8.0 → v3.10.1](https://github.com/asottile/pyupgrade/compare/v3.8.0...v3.10.1)\n- [github.com/psf/black: 23.3.0 → 23.7.0](https://github.com/psf/black/compare/23.3.0...23.7.0)\n- [github.com/PyCQA/flake8: 6.0.0 → 6.1.0](https://github.com/PyCQA/flake8/compare/6.0.0...6.1.0)'],
  ])('prints no reason for %s', (subject, body) => {
    const { decisions, leftOut } = selectForFile([commit(subject, body)], 30);
    expect(renderDecisionsFile(decisions, { leftOut })).not.toContain('Why:');
  });

  it('keeps a Portuguese body that opens with "Remove", which is Portuguese too', () => {
    const body = 'Remove o arquivo antigo porque não é mais usado por nenhum cliente';
    expect(selectForFile([commit('fix: remover arquivo antigo', body)], 30).decisions[0]?.reason).toBe(body);
  });

  it('still prints a stated cause after an English commit verb', () => {
    // A feat, because a fix-shaped subject needs a stated choice on the English path (align-cli#726), not just a cause.
    const subject = 'feat: drop the fastify-sentry plugin (#6131)';
    const body = 'Remove @immobiliarelabs/fastify-sentry community plugin since it\'s no longer maintained.';
    expect(selectForFile([commit(subject, body)], 30).decisions[0]?.reason).toMatch(/since it's no longer maintained/);
  });
});

/** Review round 2 (CodeRabbit on #775), 6 Dec 2026. */
describe('review round 2', () => {
  it('keeps an explicit choice in a feat squash list, with no causal word', () => {
    const subject = 'feat: cache sessions (#9)';
    const body = '* feat: cache sessions\n\nWe prefer Redis over Memcached for the session store on every node.\n\n* fix lint';
    expect(selectForFile([commit(subject, body)], 30).decisions[0]?.reason).toMatch(/^We prefer Redis over Memcached/);
  });

  it('reads a 100,000-character token without a dot in linear time', { timeout: 2000 }, () => {
    const body = `This body pastes a long blob because the log was attached inline. ${'a'.repeat(100_000)}`;
    expect(() => selectForFile([commit('feat: attach the log', body)], 30)).not.toThrow();
  });

  it.each([
    ['a link with no space before it', '因为客户端会重复发送请求，所以我们改为在服务端去重，避免会话被锁定。详见https://example.com/123'],
    ['a dotted name inside the sentence', '因为Vue.js的响应式系统会重复渲染组件，所以我们改为手动控制更新，避免页面卡顿。'],
  ])('keeps a Chinese reason with %s', (_name, body) => {
    expect(selectForFile([commit('fix: 修复会话锁定', body)], 30).decisions[0]?.reason).toMatch(/^因为/);
  });

  it('keeps the last word of a sentence: a full stop is not a dotted name', () => {
    // Exactly eight words, so losing "reintenta." would drop the body under the word floor.
    const body = 'Se cambia el token porque el cliente reintenta.';
    expect(selectForFile([commit('fix: token del cliente', body)], 30).decisions[0]?.reason).toBe(body);
  });

  it('keeps a Polish body whose only English-looking word is "to" ("this")', () => {
    const body = 'Zmieniamy cache na Redis, ponieważ to pozwala uniknąć utraty sesji podczas restartu serwera.';
    expect(selectForFile([commit('fix: cache sesji', body)], 30).decisions[0]?.reason).toBe(body);
  });

  it('does not read a file name such as test.js as the verb "test"', () => {
    const body = 'test.js dipilih karena setiap permintaan harus memakai sesi terpisah selama pemrosesan data pengguna';
    expect(selectForFile([commit('fix: sesi terpisah', body)], 30).decisions[0]?.reason).toBe(body);
  });
});
