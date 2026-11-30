/**
 * L9: the client-side secret scan for `align share`. Refuse and SHOW which kind of secret was found,
 * never the secret itself: the match is not printed, logged or returned, only its placeholder name.
 *
 * `secret-patterns.json` is vendored byte for byte from align-stack `config/secret-patterns.json`
 * (last changed in align-stack commit 292e07017). It is the same list brain redacts with and the
 * gateway refuses on at POST /ingest/batch, so a share that passes here is not refused there for a
 * credential shape. `share-secret-patterns.test.ts` pins the file's sha256 and one positive and one
 * near-miss per newer shape; a pattern added server-side but not copied here only means the SERVER
 * refuses a share this scan let through, so re-vendor the file and update that pin together.
 */
import patterns from './secret-patterns.json' with { type: 'json' };

export interface SecretFinding {
  /** Which field of the share held it: `title`, `summary`, `source_url`, `note`. */
  field: string;
  /** The placeholder the redactor would write, for example `<GITHUB_TOKEN>`. Never the match. */
  placeholder: string;
}

const placeholderOf = (replacement: string): string => /<[A-Z0-9_]+>/.exec(replacement)?.[0] ?? '<SECRET>';

/**
 * One local change to the vendored list, made at compile time so the file stays byte for byte the server's: the
 * env-style name pattern's unbounded `[A-Z0-9_]*` halves are capped at 64 characters each. Unbounded, a long run of
 * capitals with the word repeated in it (an env dump, `XTOKENX` x 28,571) backtracks once per repeat: 3.3 s on
 * 200 KB. A variable name longer than 64 characters on either side of the word is the only thing it now misses.
 */
const bounded = (p: string): string => p.split('[A-Z0-9_]*').join('[A-Z0-9_]{0,64}');

interface Compiled { re: RegExp; placeholder: string }
const COMPILED: Compiled[] = [
  ...patterns.case_insensitive.map(([p, r]) => ({ re: new RegExp(bounded(p as string), 'i'), placeholder: placeholderOf(r as string) })),
  ...patterns.case_sensitive.map(([p, r]) => ({ re: new RegExp(bounded(p as string)), placeholder: placeholderOf(r as string) })),
];
const AWS_BARE = new RegExp(patterns.aws_bare_secret, 'g');
const AWS_CONTEXT = patterns.aws_context_chars;

/** Placeholder names found in `text`, each once, in pattern order. */
export function secretsIn(text: string): string[] {
  const found: string[] = [];
  for (const c of COMPILED) {
    if (found.includes(c.placeholder)) continue;
    const judged = c.placeholder === '<CREDENTIALS>' || c.placeholder === '<URL_CREDENTIALS>';
    if (!judged) { if (c.re.test(text)) found.push(c.placeholder); continue; }
    // A digest, build id or placeholder URI is not a credential (see isExempt), so judge every match, not the first.
    const all = new RegExp(c.re.source, 'gi');
    const replacement = c.placeholder === '<CREDENTIALS>' ? '<CREDENTIALS>' : '<URL_CREDENTIALS>';
    for (let m = all.exec(text); m; m = all.exec(text)) {
      if (!isExempt(replacement, m[0], text, m.index)) { found.push(c.placeholder); break; }
    }
  }
  // The bare AWS secret shape is only a secret near the word "aws", exactly as the server decides.
  AWS_BARE.lastIndex = 0;
  for (let m = AWS_BARE.exec(text); m; m = AWS_BARE.exec(text)) {
    const near = text.slice(Math.max(0, m.index - AWS_CONTEXT), m.index + m[0].length + AWS_CONTEXT).toLowerCase();
    if (near.includes('aws') && !found.includes('<AWS_SECRET_KEY>')) found.push('<AWS_SECRET_KEY>');
  }
  return found;
}

/** Scan every named field; one finding per (field, placeholder). */
export function scanForSecrets(fields: Array<{ field: string; text: string | null | undefined }>): SecretFinding[] {
  const out: SecretFinding[] = [];
  for (const f of fields) {
    if (!f.text) continue;
    for (const placeholder of secretsIn(f.text)) out.push({ field: f.field, placeholder });
  }
  return out;
}

/**
 * Query parameters that carry a secret in the URL itself (a Zoom `pwd`, a signed link's signature, a token).
 * The decision's URL is sent and shown, so one of these is refused like a token in the text, never stripped:
 * stripping would change which item the URL names. The VALUE is never reported, only the parameter name.
 */
const SECRET_PARAMS = /^(?:token|access[_-]?token|id[_-]?token|refresh[_-]?token|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|pwd|passcode|sig|signature|x-amz-signature|x-amz-credential|auth|authorization)$/i;

export function scanSourceUrl(url: string): SecretFinding[] {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return []; }
  const names = new Set<string>();
  for (const [k, v] of parsed.searchParams) if (v !== '' && SECRET_PARAMS.test(k)) names.add(k.toLowerCase());
  return [...names].map((n) => ({ field: `source_url (parameter ${n})`, placeholder: '<URL_SECRET_PARAM>' }));
}

/**
 * Tag characters (U+E0000-E007F) render as nothing but a model reads them as text, so they can hide an
 * instruction inside a title or note. The secret scan cannot see them and a person cannot either, so a share
 * containing one is refused (naming the field) rather than sent.
 */
const HIDDEN = /[\u{E0000}-\u{E007F}]/u;

export function scanHiddenText(fields: Array<{ field: string; text: string | null | undefined }>): SecretFinding[] {
  return fields.filter((f) => f.text && HIDDEN.test(f.text)).map((f) => ({ field: f.field, placeholder: '<HIDDEN_TEXT>' }));
}

export interface Redaction { text: string; count: number }

/**
 * The same list, for REWRITING instead of refusing: what local capture, `align mark`, every import
 * and MCP align_capture run before anything reaches the local graph. Each match becomes the
 * pattern's own replacement, exactly as brain redacts server-side: its `\1` is filled from the match,
 * so a captured prefix such as `password: ` or `postgres://` is kept and only the secret goes. Applied in
 * list order, each pattern over the previous one's output, like the server. `count` is the number
 * of spans replaced. The raw value is never returned, logged or stored.
 */
interface Rewrite { re: RegExp; replacement: string }
const REWRITES: Rewrite[] = [
  ...patterns.case_insensitive.map(([p, r]) => ({ re: new RegExp(bounded(p as string), 'gi'), replacement: r as string })),
  ...patterns.case_sensitive.map(([p, r]) => ({ re: new RegExp(bounded(p as string), 'g'), replacement: r as string })),
];

/**
 * A content digest (`sha256:9f86d0...`, `fnv1a64:c279bbc7...`: a known hash-algorithm name, then pure hex, of any length) has the `label:value` shape the generic credentials pattern claims. Brain
 * redacts it too, but there the original is kept elsewhere; here the redacted text IS the only copy, so a digest in a
 * commit message or a decision would be lost for nothing. Kept as written, and not counted.
 */
const DIGEST = /^(?:sha(?:1|224|256|384|512(?:[_-]?(?:224|256))?)|sha3[_-]?(?:224|256|384|512)|md[245]|blake(?:2[bs]?|3)|fnv(?:1a?)?[_-]?(?:32|64|128)|crc(?:16|32|64)c?|xxh(?:32|64|3|128)|xxhash(?:32|64)?|murmur(?:2|3)(?:[_-]?\d+)?|cityhash(?:32|64|128)?|siphash(?:24)?|adler32|ripemd(?:160)?|whirlpool):[0-9a-f]+$/i;

/**
 * A build fingerprint written `build:3f9c...` has the `label:value` shape too. Kept as written when BOTH hold:
 * the value is a pure hex identifier (a git SHA of 7-40 characters or a 64-character sha256), and the label's last word
 * names an identifier (build, build_id, fingerprint, hash, sha, commit, checksum, digest, rev, revision). Everything
 * else with that shape is still a credential: the same hex under `admin:` or `password:`, a non-hex value under
 * `build:`, a hex run of any other length, a label such as `buildtoken` whose last word is not on the list, and any
 * label carrying a credential word before the identifier word (`password_hash`, `api_key_commit`).
 */
const HEX_ID = /^(?:[0-9a-f]{7,40}|[0-9a-f]{64})$/i;
const ID_LABEL = /^(?:[a-z0-9]+[_.-])*(?:build[_.-]?id|build|fingerprint|hash|sha\d{0,3}|commit|checksum|digest|rev|revision)$/i;
// Any credential word ANYWHERE in the label disqualifies it: `password_hash:<md5>` ends in an identifier word and
// is still a stored password hash. Matching more than needed only redacts more, which is the safe direction.
const CREDENTIAL_WORD = /pass|secret|token|key|auth|cred|private|api|session|cookie|bearer/i;
const isBuildIdentifier = (match: string): boolean => {
  const i = match.indexOf(':');
  if (i <= 0) return false;
  const label = match.slice(0, i);
  return ID_LABEL.test(label) && !CREDENTIAL_WORD.test(label) && HEX_ID.test(match.slice(i + 1));
};

/**
 * An OpenSSH key fingerprint, `SHA256:` then exactly 43 base64 characters (what `ssh-keygen -l` prints and commit
 * signature notes quote), is a hash of a PUBLIC key. Judged on the text at the match, not on the match: the base64
 * alphabet has `/`, which ends the generic pattern's match early. Any other length, or any other label, is not this.
 * It is exempt only as an EXACT token: if more value characters run on after the 43 (`_`, `-`, `.` and a letter,
 * `=`), the whole match is not a fingerprint and is redacted, so a secret cannot ride behind one.
 */
const SSH_FINGERPRINT = /^sha256:[A-Za-z0-9+/]{43}(?![A-Za-z0-9+/=_-])(?!\.[A-Za-z0-9])/i;
const isPublicFingerprint = (text: string, offset: number): boolean => SSH_FINGERPRINT.test(text.slice(offset));

/**
 * A Tailwind variant written `dark:bg-gray-900` or `sm:grid-cols-2` has the `label:value` shape too. Kept as written when
 * the label is a known variant AND the value is a lowercase, hyphenated utility (`bg-gray-900`, `bg-[#1da1f2]`), allowing
 * the quote or bracket that closes the attribute to ride on the end of the match. The same label over a value that is
 * not a utility (`dark:3f9c2a1e7b4d`, `sm:Xk9dL2mQ7pRs`) is still a credential.
 */
const UI_VARIANT = /^(?:(?:group|peer)-)?(?:dark|light|sm|md|lg|xl|hover|focus|focus-visible|focus-within|active|disabled|visited|checked|first|last|odd|even|invalid|placeholder|selection|motion-safe|motion-reduce|rtl|ltr)$/i;
/** The first word of a Tailwind utility. A hyphenated lowercase value that does not start with one (`a1b2c3d4-e5f6-...`, a UUID) is not a class. */
const UTILITY_PREFIX = new Set((
  'bg text border grid flex inline block hidden w h p px py pt pb pl pr m mx my mt mb ml mr ring shadow opacity font rounded gap space translate ' +
  'scale rotate top left right bottom inset z underline items justify self cols col row overflow transition duration animate cursor outline divide ' +
  'fill stroke leading tracking max min order object aspect line truncate sr pointer select resize list decoration placeholder caret accent from via ' +
  'to float clear columns break whitespace content basis grow shrink table filter blur brightness contrast backdrop drop invert sepia saturate hue grayscale ' +
  'size not hover focus group peer'
).split(' '));
const UTILITY_VALUE = /^!?-?([a-z][a-z0-9]*)(?:-[a-z0-9[\]#.%_]+)+$/;
const isUiClass = (match: string): boolean => {
  const i = match.indexOf(':');
  if (i <= 0) return false;
  const value = match.slice(i + 1).replace(/["'`>)},;]+$/, '');
  const utility = UTILITY_VALUE.exec(value);
  // A credential word anywhere in the value (`my-secret-pass-1234`: `my-` is a margin utility) keeps it a credential.
  return UI_VARIANT.test(match.slice(0, i)) && utility !== null && UTILITY_PREFIX.has(utility[1]!) && !CREDENTIAL_WORD.test(value);
};

/** `mailto:jane.doe1@example.com`: the match stops at the `@`, so it is judged on the text that follows it. Only an address is exempt. */
const isMailtoAddress = (text: string, offset: number, match: string): boolean =>
  /^mailto:/i.test(match) && text[offset + match.length] === '@';

/** A `label:value` span that is not a credential: a content digest, a build id, a public key fingerprint, a UI class or a mailto address. */
const isNotACredential = (match: string, text: string, offset: number): boolean =>
  DIGEST.test(match) || isBuildIdentifier(match) || isPublicFingerprint(text, offset) || isUiClass(match) || isMailtoAddress(text, offset, match);

/**
 * A URI whose username AND password are both placeholders (`scheme://user:password@host`, `<user>:<pass>`,
 * `${DB_USER}:${DB_PASS}`) is a worked example in docs or a commit message, not a credential, and the redacted text is
 * the only copy the graph keeps. Either half being anything else (`admin:password`, `user:S3cr3t`) is still redacted.
 * Local only: the vendored pattern file is unchanged, so the server still redacts these, which is the safe direction.
 */
const PLACEHOLDER_USER = /^(?:user(?:name)?|usr|login|name|db_?user|USER(?:NAME)?)$/i;
const PLACEHOLDER_PASS = /^(?:pass(?:word)?|passwd|pwd|secret|db_?pass(?:word)?)$/i;
/** An env-style name: ALL_CAPS, case-sensitive, so `$Hunter2` is not one. */
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const MASK = /^(?:%s|\*{3,}|x{3,}|X{3,}|\.{3})$/;
/** `<x>`, `{x}`, `${x}`, `$x`: a placeholder only when x itself is a placeholder word or an env-style name. */
const TEMPLATE_WRAP = /^(?:<([^<>\s]+)>|\{([^{}\s]+)\}|\$\{([^{}\s]+)\}|\$([^\s{}$]+))$/;
const isTemplate = (v: string, word: RegExp): boolean => {
  if (MASK.test(v)) return true;
  const m = TEMPLATE_WRAP.exec(v);
  const inner = m && (m[1] ?? m[2] ?? m[3] ?? m[4]);
  return Boolean(inner) && (word.test(inner!) || ENV_NAME.test(inner!));
};
const URL_PLACEHOLDER = /:\/\/([^/\s:@]+):([^/\s:@]+)@$/;
const isPlaceholderUrlCredential = (match: string): boolean => {
  const m = URL_PLACEHOLDER.exec(match);
  if (!m) return false;
  const [, user, pass] = m as unknown as [string, string, string];
  return (PLACEHOLDER_USER.test(user) || isTemplate(user, PLACEHOLDER_USER)) && (PLACEHOLDER_PASS.test(pass) || isTemplate(pass, PLACEHOLDER_PASS));
};
const isExempt = (replacement: string, match: string, text: string, offset: number): boolean =>
  (replacement === '<CREDENTIALS>' && isNotACredential(match, text, offset)) ||
  (replacement.includes('<URL_CREDENTIALS>') && isPlaceholderUrlCredential(match));

export interface SecretMatch { placeholder: string; match: string }

/**
 * Every span the list would rewrite, each judged independently on the original text (redactSecrets applies them in
 * sequence). The caller decides which kinds matter. Never log or return the `match` of a real finding.
 */
const MATCHERS = REWRITES.map((w) => ({ w, re: new RegExp(w.re.source, w.re.flags) }));
export function secretMatches(text: string): SecretMatch[] {
  const out: SecretMatch[] = [];
  for (const { w, re } of MATCHERS) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (m[0] === '') { re.lastIndex += 1; continue; }
      if (isExempt(w.replacement, m[0], text, m.index)) continue;
      out.push({ placeholder: placeholderOf(w.replacement), match: m[0] });
    }
  }
  return out;
}

/** The bare 40-character AWS secret shape, which is a secret only with a label (see the pre-check). */
export const AWS_BARE_SECRET = new RegExp(patterns.aws_bare_secret, 'g');

export function redactSecrets(text: string): Redaction {
  let count = 0;
  let out = text;
  for (const w of REWRITES) {
    out = out.replace(w.re, (...args: unknown[]) => {
      const offset = args.find((a, i) => i > 0 && typeof a === 'number') as number;
      const whole = args[args.length - 1] as string;
      if (isExempt(w.replacement, args[0] as string, whole, offset)) return args[0] as string;
      count += 1;
      // replace() passes the match, then each capture group, then the offset (the first number).
      const groups = args.slice(1, args.findIndex((a, i) => i > 0 && typeof a === 'number'));
      return w.replacement.replace(/\\(\d)/g, (_m, d: string) => String(groups[Number(d) - 1] ?? ''));
    });
  }
  // The bare AWS secret shape, only near the word "aws" (secretsIn's rule, judged on the text as it stands now).
  const source = out;
  out = source.replace(AWS_BARE, (m: string, offset: number) => {
    const near = source.slice(Math.max(0, offset - AWS_CONTEXT), offset + m.length + AWS_CONTEXT).toLowerCase();
    if (!near.includes('aws')) return m;
    count += 1;
    return '<AWS_SECRET_KEY>';
  });
  return { text: out, count };
}
