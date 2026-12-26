/**
 * POST /tool-call-check: the one question and the one answer, for any AI app that can run a command or call an address before a
 * tool runs. The field names follow the PreToolUse shape (`session_id`, `tool_use_id`, `tool_name`, `tool_input`). This file is a copy:
 * Align's server owns the shape, and the conformance cases in __tests__/tool-calls/conformance come from it too.
 *
 * THIS SHAPE IS A PROMISE. Copies of it run on people's laptops. Add optional fields; never rename, remove or re-mean one.
 *
 * HOW A CALLER READS THE STATUS
 *   200 with a known `decision`   obey it
 *   401, 403                      the sign-in is not good for this. The call goes ahead as "not checked"; tell the person to sign in again
 *   anything else                 no answer, whatever the body says: a timeout, a dead connection, any other status, a body that is
 *                                 not this shape, a `decision` not listed below. The call goes ahead as "not checked"
 *
 * WHAT MAY BE SENT AGAIN, as a late record: a call that got a timeout, a dead connection, 408, 429 or 5xx. After any other status
 * the same request would fail the same way, so drop it.
 *
 * SIZE. A request is at most 1 MiB. For a bigger call leave `tool_input` out, and the content is answered as not checked.
 */

interface WhichCall {
  /** The app's id from GET /tool-call-check/apps. An id this Align does not know yet gets the true verdict, and the caller weakens it to what its app can do. */
  app: string;
  /**
   * Names the call within its session, 1 to 200 characters. An app with none: make one up, and use the same one in the late record.
   * Without a `session_id` it must be unique on its own ("call_1" is not), or two calls are counted as one.
   */
  tool_use_id: string;
  /** At most 200 characters. */
  session_id?: string | null;
  /** The tool's own name on its server ("save_issue"), without the app's prefix for the server. 1 to 200 characters. */
  tool_name: string;
  /**
   * Where the call goes, as this machine is set up. `origin` is scheme and host only ("https://mcp.linear.app"). A path or a query
   * can hold a key, so do not send one; Align drops it unread. Leave `origin` out for a server that runs on the machine. A known
   * origin gets the access rules as well as the content rules; a name alone gets the content rules only.
   * `name` is at most 200 characters and `origin` at most 2,000. A request past any limit here is answered `not_checked`.
   */
  server?: { name?: string; origin?: string };
}
export interface LiveCheckRequest extends WhichCall {
  /** The arguments. Judged in memory, never stored. Left out of a live call means "not sent", and the content is answered as not checked. A tool that takes none has `{}`. */
  tool_input?: unknown;
  late?: undefined;
}
/**
 * A call that already ran without an answer. Recorded as "not checked" and judged on nothing. Stored once per company, person or agent,
 * app, session, tool and `tool_use_id`, so it is safe to send twice. If a rule did refuse the call and the answer never arrived, both
 * records stay: a rule spoke, and the call ran anyway.
 */
export interface LateRecordRequest extends WhichCall {
  tool_input?: undefined;
  /** When the call ran, as new Date().toISOString() writes it. */
  late: { called_at: string };
}
export type ToolCallCheckRequest = LiveCheckRequest | LateRecordRequest;

/** The parts of the check that can go unjudged on their own. More may be added. `personal_names`: names and phone numbers, which no pattern can find. */
export type CheckPart = 'access_rules' | 'content_rules' | 'personal_names';

interface Answered {
  /** A short code. New ones appear without notice, so show `message` and never branch on this. */
  reason: string;
  /** Names this answer. Where a rule refused, it is also the id of Align's record, unless that minute's cap on records left it out. */
  reference_id: string;
  /** What was not judged, whatever the decision. Absent or empty: everything this check covers was. */
  not_checked_parts?: string[];
}
/**
 * `allow`        every rule this check covers was read, and none that may act on this call refused it. A rule the company is only
 *                watching may have matched: Align records that, and the caller is told `allow`. It never covers folder, team and
 *                project access, the data boundary, outside content or an agent's team role: only a call through Align sees those
 * `not_checked`  nothing refused, and some of it was not judged (`not_checked_parts`). It is not a pass: let the call go, and never
 *                write "allowed" or "passed" for it
 */
export type ToolCallCheckResponse =
  | (Answered & { decision: 'allow' | 'not_checked'; message?: string })
  | (Answered & {
      decision: 'warn' | 'stop';
      /** One sentence for the person. */
      message: string;
      /** The rule behind it, only when this person may read it. */
      rule?: { decision_id: string; line: string };
    });
