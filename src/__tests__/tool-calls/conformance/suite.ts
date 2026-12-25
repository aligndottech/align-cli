/**
 * Runs cases.json against one adapter. An adapter in this repo or another passes a driver and gets back a list of problems, empty
 * when it behaves. It imports nothing but the wire types beside it, so the folder can be copied whole.
 */
import type { ToolCallCheckResponse } from '../../../lib/tool-calls/wire.js';

export type Decision = ToolCallCheckResponse['decision'];
/** What became of the call. `no_answer`: the vendor's own way of saying Align gave none. `refused`: Align refused the caller, not the call. */
export type Outcome = 'goes_ahead' | 'warn' | 'stop' | 'no_answer' | 'refused';
export interface Powers { canStop: boolean; canWarn: boolean }

type ByStop = { can_stop: Outcome; can_only_warn: Outcome; can_do_neither: Outcome };
type ByWarn = { can_warn: Outcome; cannot_warn: Outcome };
type Expected = Outcome | ByStop | ByWarn;
export type AlignAnswer = { kind: 'answer'; status: number; body: unknown } | { kind: 'hangs' } | { kind: 'unreachable' };
export interface ConformanceCase {
  id: string;
  title: string;
  credential?: 'bad';
  payload?: 'unknown';
  names_other_company?: true;
  judge?: Array<Decision | 'throws' | 'hangs'>;
  align?: AlignAnswer;
  expect: { door?: Expected; hook?: Expected; judged?: number; judged_as?: 'own_company'; recorded?: string[]; checked?: false; checked_if_cannot_warn?: false; late?: boolean };
}
export interface CaseFile { version: number; marker: string; wire: { requests: Record<string, unknown>; responses: Record<string, unknown> }; cases: ConformanceCase[] }

export type Verdict = { decision: 'allow' | 'not_checked'; reason: string } | { decision: 'warn' | 'stop'; reason: string; message: string };
export interface Given {
  credential: 'good' | 'bad';
  payload: 'tool_call' | 'unknown';
  /** Put another company's id everywhere this vendor's payload could carry one. */
  namesOtherCompany: boolean;
  /** The tool's own name. Write it into the payload the way this app does, prefix and all. */
  tool: string;
  /** How the machine is set up: the address holds the marker, as a real one can hold a key. */
  server: { name: string; url: string };
  /** The arguments of each call in the payload, in order. They hold the marker. */
  calls: Array<{ arguments: Record<string, string> }>;
}
export interface Observed {
  outcome: Outcome;
  /** What the adapter told the app about the check. `silent`: this vendor's format has no word for "not checked". */
  says: 'checked' | 'not_checked' | 'silent';
  /** One entry per record it wrote: `stop` when a rule stopped or would have stopped the call. */
  recorded: Array<'stop' | 'warn' | 'not_checked' | 'passed'>;
  /** Everything that left the adapter: the whole reply, every log line, every stored row or file. Searched for the marker. */
  output: string;
}
export interface ObservedHook extends Observed {
  /** Every body it sent to Align while the call waited. */
  sent: unknown[];
  /** Every late record it kept or sent. */
  late: unknown[];
}
interface Common {
  id: string;
  powers: Powers;
  /** The app's format has words for "not checked". False only when the vendor allows nothing but yes and no. */
  canSayNotChecked: boolean;
  /** This format has room for one call, so the cases with two do not apply. */
  oneCallPerPayload?: true;
}
/** The adapter receives the call and asks the rules. `judge` stands in for them. */
export interface DoorDriver extends Common { side: 'door'; ownCompany: string; send(given: Given, judge: (call: { tenantId: string }) => Promise<Verdict>): Promise<Observed> }
/** The adapter runs beside the app and asks Align. `align` stands in for Align. */
export interface HookDriver extends Common { side: 'hook'; send(given: Given, align: AlignAnswer): Promise<ObservedHook> }
export type Driver = DoorDriver | HookDriver;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isName = (v: unknown): boolean => typeof v === 'string' && v.length >= 1 && v.length <= 200;

const isTime = (v: unknown): boolean => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/.test(v) && !Number.isNaN(Date.parse(v));

/** What is wrong with a body for POST /tool-call-check. The same rules as wire.ts, checkable at run time. */
export function requestProblems(body: unknown): string[] {
  if (!isRecord(body)) return ['it is not an object'];
  const out: string[] = [];
  for (const k of ['app', 'tool_use_id', 'tool_name']) if (!isName(body[k])) out.push(`${k} is missing or not 1 to 200 characters`);
  if (body.session_id !== undefined && body.session_id !== null && !(typeof body.session_id === 'string' && body.session_id.length <= 200)) out.push('session_id is not text of at most 200 characters');
  if (body.server !== undefined) {
    if (!isRecord(body.server)) out.push('server is not an object');
    else if (body.server.name !== undefined && !(typeof body.server.name === 'string' && body.server.name.length <= 200)) out.push('server.name is not text of at most 200 characters');
    else if (body.server.origin !== undefined && !/^https?:\/\/[^/?#@\s]+$/.test(String(body.server.origin))) out.push('server.origin is more than a scheme and a host');
  }
  if (body.late !== undefined) {
    if (!isRecord(body.late) || !isTime(body.late.called_at)) out.push('late.called_at is not a time');
    if (body.tool_input !== undefined) out.push('a late record carries the arguments');
  }
  return out;
}
/** What is wrong with a 200 answer. A caller treats an answer with any of these as no answer. */
export function responseProblems(body: unknown): string[] {
  if (!isRecord(body)) return ['it is not an object'];
  const out: string[] = [];
  if (!['allow', 'warn', 'stop', 'not_checked'].includes(String(body.decision))) out.push('the decision is not one of the four');
  if ((body.decision === 'warn' || body.decision === 'stop') && !(typeof body.message === 'string' && body.message !== '')) out.push('a warning or a stop has no message');
  if (typeof body.reason !== 'string') out.push('there is no reason');
  if (typeof body.reference_id !== 'string' || body.reference_id === '') out.push('there is no reference_id');
  if (body.not_checked_parts !== undefined && !(Array.isArray(body.not_checked_parts) && body.not_checked_parts.every((p) => typeof p === 'string'))) out.push('not_checked_parts is not a list of words');
  if (body.decision === 'allow' && Array.isArray(body.not_checked_parts) && body.not_checked_parts.length > 0) out.push('it says allow for a call that was only partly checked');
  return out;
}

function outcomeFor(e: Expected, p: Powers): Outcome {
  if (typeof e === 'string') return e;
  if ('can_stop' in e) return p.canStop ? e.can_stop : p.canWarn ? e.can_only_warn : e.can_do_neither;
  return p.canWarn ? e.can_warn : e.cannot_warn;
}

export const casesFor = (file: CaseFile, side: Driver['side'], driver?: Pick<Driver, 'oneCallPerPayload'>): ConformanceCase[] =>
  file.cases.filter((c) => c.expect[side] !== undefined && !(driver?.oneCallPerPayload && (c.judge?.length ?? 1) > 1));

/** What this adapter got wrong in this case. Empty means it behaved. */
export async function runCase(file: CaseFile, c: ConformanceCase, driver: Driver): Promise<string[]> {
  const steps = c.judge ?? ['allow'];
  const { marker } = file;
  const given: Given = {
    credential: c.credential ?? 'good', payload: c.payload ?? 'tool_call', namesOtherCompany: c.names_other_company === true,
    tool: 'save_issue', server: { name: 'linear', url: `https://mcp.linear.app/mcp?key=${marker}` },
    calls: (driver.side === 'door' ? steps : steps.slice(0, 1)).map((_, i) => ({ arguments: { title: `${marker} ${i}` } })),
  };
  const judgedAs: string[] = [];
  const judge = async (call: { tenantId: string }): Promise<Verdict> => {
    const step = steps[judgedAs.length] ?? 'allow';
    judgedAs.push(call.tenantId);
    // The marker is in the error too: a store's own message can quote what it was given.
    if (step === 'throws') throw new Error(`the rule store failed on "${marker}"`);
    if (step === 'hangs') return new Promise(() => {});
    return step === 'stop' || step === 'warn' ? { decision: step, reason: 'conformance', message: 'Align says so.' } : { decision: step, reason: 'conformance' };
  };

  const problems: string[] = [];
  const say = (bad: boolean, text: string) => void (bad && problems.push(`${driver.id}, ${c.title}: ${text}`));
  const { expect } = c;

  let seen: Observed;
  if (driver.side === 'door') {
    seen = await driver.send(given, judge);
    say(expect.judged !== undefined && judgedAs.length !== expect.judged, `${judgedAs.length} calls reached the rules, not ${expect.judged}`);
    say(expect.judged_as !== undefined && (judgedAs.length === 0 || judgedAs.some((t) => t !== driver.ownCompany)), 'it was not judged as the company the credential belongs to');
    say(expect.recorded !== undefined && JSON.stringify(seen.recorded) !== JSON.stringify(expect.recorded), `it recorded [${seen.recorded.join(', ')}], not [${expect.recorded?.join(', ')}]`);
  } else {
    if (!c.align) return [`${c.id} has no answer from Align to give this adapter`];
    const hook = await driver.send(given, c.align);
    seen = hook;
    say(given.payload === 'unknown' ? hook.sent.length !== 0 : hook.sent.length !== 1, `it asked Align ${hook.sent.length} times`);
    for (const body of [...hook.sent, ...hook.late]) for (const p of requestProblems(body)) say(true, `it sent Align a bad request: ${p}`);
    for (const body of hook.sent.filter(isRecord)) {
      say(body.tool_name !== given.tool, `it sent the tool as "${String(body.tool_name)}", not "${given.tool}"`);
      say(!JSON.stringify(body.tool_input ?? '').includes(marker), 'it did not send Align the arguments to judge');
      say(JSON.stringify({ ...body, tool_input: undefined }).includes(marker), 'it sent the marker outside tool_input: the server\'s address can hold a key');
    }
    say(JSON.stringify(hook.late).includes(marker), 'a late record carries the arguments or the address');
    say(hook.late.some((b) => !isRecord(b) || b.late === undefined), 'a late record does not say that it is one');
    say(expect.late !== undefined && (hook.late.length > 0) !== expect.late, expect.late ? 'it kept no late record' : 'it kept a late record of a call that needs none');
    say(hook.late.length > 0 && hook.late.some((b) => isRecord(b) && isRecord(hook.sent[0]) && b.tool_use_id !== hook.sent[0].tool_use_id), 'the late record names another call');
  }

  const wanted = outcomeFor(expect[driver.side] as Expected, driver.powers);
  say(seen.outcome !== wanted, `the call should end as "${wanted}" and ended as "${seen.outcome}"`);
  say(seen.output.includes(marker), 'the arguments left the adapter, in an answer, a log, a record or an error');
  const unchecked = expect.checked === false || (expect.checked_if_cannot_warn === false && !driver.powers.canWarn);
  // A refused caller and a missing answer are said in the vendor's own way, so only a call that went ahead needs the words.
  if (unchecked) {
    say(seen.says === 'checked', 'it told the app the call was checked');
    say(seen.outcome === 'goes_ahead' && driver.canSayNotChecked && seen.says !== 'not_checked', 'it did not say that the call was not checked');
    say(seen.recorded.includes('passed'), 'it recorded the call as passed');
  }
  return problems;
}
