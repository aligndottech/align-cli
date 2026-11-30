import { describe, expect, it } from 'vitest';
import { redactSecrets, secretMatches, secretsIn } from '../lib/share/secret-scan.js';

// A user-reported import redacted a commit message that documents a connection-string pattern with a
// worked example: a URI whose username and password are the words "user" and "password". That is a template, not a
// credential, and the redacted text is the only copy the graph keeps. Every "kept" case sits next to a "still redacted"
// case on the other side of the same boundary. Fixtures are built by concatenation so no scanner reads a literal.
const fx = (...parts: string[]): string => parts.join('');
const kept = (text: string): void => {
  const r = redactSecrets(text);
  expect(r.text).toBe(text);
  expect(r.count).toBe(0);
  expect(secretsIn(text)).toEqual([]);
  expect(secretMatches(text)).toEqual([]);
};
const redacted = (text: string, raw: string): void => {
  const r = redactSecrets(text);
  expect(r.text).not.toContain(raw);
  expect(r.count).toBeGreaterThan(0);
  expect(secretsIn(text)).toContain('<URL_CREDENTIALS>');
  expect(secretMatches(text).map((m) => m.placeholder)).toContain('<URL_CREDENTIALS>');
};

describe('a URI whose username and password are both placeholders is not a credential', () => {
  it.each([
    fx('Detect a DATABASE_URL like postgres://', 'user:password', '@host:5432/db in the scanner.'),
    fx('scheme://', 'username:password', '@host'),
    fx('redis://', 'user:pass', '@localhost:6379'),
    fx('mongodb://', '<user>:<password>', '@cluster0.example.net'),
    fx('postgres://', '${DB_USER}:${DB_PASSWORD}', '@db/app'),
    fx('postgres://', '$DB_USER:$DB_PASS', '@db/app'),
    fx('amqp://', '{user}:{pass}', '@broker'),
    fx('mysql://', 'USER:PASSWORD', '@host/db'),
  ])('keeps %s', (t) => kept(t));

  it('still redacts a URI where either half is a real value', () => {
    redacted(fx('postgres://', 'admin:', 'hunter2pass', '@db.example.com'), 'hunter2pass');
    redacted(fx('postgres://', 'user:', 'S3cr3tP4ss', '@db.example.com'), 'S3cr3tP4ss'); // placeholder user, real password
    redacted(fx('postgres://', 'svc_app:', 'password', '@db.example.com'), 'svc_app:password'); // real user, placeholder password
    redacted(fx('redis://', '<user>:', 'Xk9dL2mQ7pRs', '@cache'), 'Xk9dL2mQ7pRs');
    redacted(fx('postgres://', '${DB_USER}:', 'p4ssw0rd123', '@db'), 'p4ssw0rd123');
    // A real-looking value inside template brackets, or a mixed-case `$` name, is not a placeholder.
    redacted(fx('postgres://', 'user:{', 'S3cr3tReal', '}@h'), 'S3cr3tReal');
    redacted(fx('postgres://', 'user:<', 'S3cr3tReal', '>@h'), 'S3cr3tReal');
    redacted(fx('postgres://', 'user:${', 'S3cr3tReal', '}@h'), 'S3cr3tReal');
    redacted(fx('postgres://', 'user:$', 'Hunter2', '@h'), 'Hunter2');
  });

  it('judges each URI in a text on its own', () => {
    const text = fx('example: postgres://', 'user:password', '@host, real: postgres://', 'admin:', 'hunter2pass', '@db');
    const r = redactSecrets(text);
    expect(r.count).toBe(1);
    expect(r.text).toContain(fx('user:password', '@host'));
    expect(r.text).not.toContain('hunter2pass');
  });
});
