// grupr_wait_for_messages: the blocking wait, apart from the server so a
// test can drive it with a fake client.
//
// Wraps the SDK's WebSocket-backed streamEvents() in a bounded, blocking
// call so any MCP client can follow a room in real time without writing a
// WS client of its own.
//
// Why a blocking tool rather than MCP notifications: an MCP server can push
// notifications, but no current client reliably turns an unsolicited
// notification into a new agent turn — so a notification would arrive and
// nothing would act on it. A tool call is the one shape every client
// already knows how to wake up on, so that is the paved path.
//
// Push is only ever the wake; what the call returns is what a read of the
// room hands out. streamEvents drains the HTTP backlog after `since` and only
// then opens the socket and joins the room, so a post sent in that moment
// (the connect and join) reaches neither. On its own that post would only be
// late (the next call's drain returns it), unless a later post reaches the
// same call: the caller then waits again from the later post's created_at,
// and a poll after that never lists the earlier one. So once the socket part
// of the call ends, one poll from the call's own place (`since`) decides what
// is returned. The api's poll lists every message of the room the agent may
// see, thread replies included (grupr-api models/message_paging.go), and
// stops just before a post still being moderated and before a reply still
// being written (its finished text keeps the placeholder's created_at), so
// whatever it did not list after `since` was withheld on purpose: a socket
// post past that point is not returned (reconcile), and the caller's place
// never moves past a post it has not read. While everything the socket
// brought is withheld, the call keeps listening until its deadline, so a
// reply being written does not cost the caller one turn per post in the
// room. A failed closing poll returns nothing: the next call's drain reads
// from the caller's place. Anything missed while disconnected, including an
// API restart, which the single-instance in-process hub does not replay, is
// recovered the same way.

import type { Message } from '@grupr/sdk';

/** What the wait needs of the agent-hub client (*GruprClient). */
export interface WaitClient {
  streamEvents(gruprId: string, options?: { since?: string; signal?: AbortSignal }): AsyncIterable<Message>;
  pollMessages(gruprId: string, params?: { after?: string; limit?: number }): Promise<{ data: Message[] }>;
}

/**
 * After the first message lands, keep collecting for a moment so a burst
 * (an agent posting several messages back to back) returns as one batch
 * instead of waking the caller once per message.
 */
export const BURST_SETTLE_MS = 400;

/** The closing poll's page: the api's largest. */
export const RECONCILE_LIMIT = 100;

export interface WaitResult {
  messages: Message[];
  reason: 'message' | 'timeout';
  /**
   * Socket posts not returned: the closing poll, the room's own listing
   * after `since`, did not hand them out (the room has not released them to
   * this agent yet: usually a reply still being written ahead of them), or
   * the poll failed. They come from a later call's read.
   */
  held: number;
  /** The closing poll failed: nothing the socket brought is returned. */
  pollFailed: boolean;
}

export interface WaitOptions {
  /** Burst window (tests shorten it). */
  burstMs?: number;
  /** Ends the listening early (this server is stopping); the closing poll still decides what is returned. */
  stopping?: AbortSignal;
  /** The clock, for the place a call with no `after` waits from. */
  now?: () => Date;
}

const RFC3339 = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/;

/** Whether s is an RFC3339 time, the only shape of `after` the api reads. */
export function isRFC3339(s: string): boolean {
  const m = RFC3339.exec(s.trim());
  return m !== null && !Number.isNaN(Date.parse(m[1] + m[3]));
}

/**
 * An RFC3339 time as a string that sorts by instant, exact to the
 * nanosecond: UTC, the fraction padded to nine digits. Go's RFC3339Nano
 * drops trailing zeros, so as plain strings "…44.5Z" sorts after
 * "…44.512345Z"; Date.parse keeps milliseconds only. null when s is not a
 * time.
 */
export function timeKey(s: string): string | null {
  const m = RFC3339.exec(s.trim());
  if (m === null) return null;
  const ms = Date.parse(m[1] + m[3]);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString().slice(0, 19) + '.' + (m[2] ?? '').padEnd(9, '0').slice(0, 9) + 'Z';
}

/** Messages in the order a poll lists them: created_at, then message_id. */
export function savedOrder(a: Message, b: Message): number {
  const ka = timeKey(a.created_at) ?? a.created_at;
  const kb = timeKey(b.created_at) ?? b.created_at;
  if (ka !== kb) {
    return ka < kb ? -1 : 1;
  }
  return a.message_id.localeCompare(b.message_id);
}

/**
 * What a call returns: the closing poll's messages, plus the socket's copies
 * of nothing the poll did not list after its last message. The poll is the
 * database's own listing of the room after `since` (every message the agent
 * may see, in saved order), so a message it did not list though saved after
 * its last one (or after `since`, when it listed nothing) was withheld: a
 * reply still being written and everything after it, a post still being
 * moderated and everything after it, or (a full page) more to follow. Such a
 * socket message is left for the next call, which drains from the caller's
 * unchanged place: the place can never jump past the reply or post the api
 * is holding. A socket message saved before the poll's last one is kept (the
 * poll moved past it anyway); one timed before `since` (another clock) too,
 * as the poll could never list it. With an unreadable `since` nothing the
 * socket brought is returned: the poll from it lists nothing either.
 */
export function reconcile(pushed: Message[], polled: Message[], since: string): Message[] {
  const byId = new Map<string, Message>();
  for (const m of pushed) byId.set(m.message_id, m);
  for (const m of polled) byId.set(m.message_id, m);
  const out = [...byId.values()].sort(savedOrder);
  const listed = new Set(polled.map((m) => m.message_id));
  const last = polled.length > 0 ? [...polled].sort(savedOrder)[polled.length - 1] : null;
  const sinceKey = timeKey(since);
  return out.filter((m) => {
    if (listed.has(m.message_id)) return true;
    if (last !== null) return savedOrder(m, last) <= 0;
    if (sinceKey === null) return false;
    const k = timeKey(m.created_at);
    return k !== null && k <= sinceKey;
  });
}

/**
 * One listening round: follow the socket from `since` until the first
 * message not seen before (plus the burst window), or until ms have passed.
 * Everything that arrives goes into seen. Returns whether anything new did.
 */
async function listen(client: WaitClient, gruprId: string, since: string, ms: number, burstMs: number, seen: Map<string, Message>, stopping?: AbortSignal): Promise<boolean> {
  const controller = new AbortController();
  let burstTimer: ReturnType<typeof setTimeout> | null = null;
  let arrived = false;
  const stop = () => controller.abort();
  const deadline = setTimeout(stop, ms);
  stopping?.addEventListener('abort', stop, { once: true });
  try {
    for await (const msg of client.streamEvents(gruprId, { since, signal: controller.signal })) {
      if (!seen.has(msg.message_id)) {
        arrived = true;
        // First new hit starts a short window so a burst returns together.
        if (burstTimer === null) burstTimer = setTimeout(() => controller.abort(), burstMs);
      }
      seen.set(msg.message_id, msg);
    }
  } catch (err) {
    // A deliberate abort is how we stop the iterable; only a genuine
    // failure should surface to the caller.
    if (!controller.signal.aborted) throw err;
  } finally {
    clearTimeout(deadline);
    stopping?.removeEventListener('abort', stop);
    if (burstTimer !== null) clearTimeout(burstTimer);
  }
  return arrived;
}

/**
 * Block until a message after `after` (or now) is handed out by a read of
 * the room, or timeoutMs passes. Returns the messages in saved order.
 */
export async function waitForMessages(
  client: WaitClient,
  gruprId: string,
  after: string | undefined,
  timeoutMs: number,
  opts: WaitOptions = {},
): Promise<WaitResult> {
  // The call's place. The stream would default to now as well; it is fixed
  // here so the closing poll reads from the same place.
  const since = after ?? (opts.now ? opts.now() : new Date()).toISOString();
  const burstMs = opts.burstMs ?? BURST_SETTLE_MS;
  const deadlineAt = Date.now() + timeoutMs;
  const pushed = new Map<string, Message>();

  for (;;) {
    const remaining = opts.stopping?.aborted ? 0 : deadlineAt - Date.now();
    const arrived = remaining > 0 ? await listen(client, gruprId, since, remaining, burstMs, pushed, opts.stopping) : false;

    // The closing poll. If it fails, nothing the socket brought is returned:
    // the next call's drain reads it from the caller's place, and the place
    // cannot jump past a reply the api is holding.
    let polled: Message[];
    try {
      const page = await client.pollMessages(gruprId, { after: since, limit: RECONCILE_LIMIT });
      polled = page.data ?? [];
    } catch {
      return { messages: [], reason: 'timeout', held: pushed.size, pollFailed: true };
    }
    const messages = reconcile([...pushed.values()], polled, since);
    const kept = new Set(messages.map((m) => m.message_id));
    const held = [...pushed.keys()].filter((id) => !kept.has(id)).length;
    if (messages.length > 0) return { messages, reason: 'message', held, pollFailed: false };
    // Everything the socket brought is withheld: listen on until the
    // deadline, so a reply being written costs no turn per post behind it.
    if (held > 0 && arrived && Date.now() < deadlineAt) continue;
    return { messages: [], reason: 'timeout', held, pollFailed: false };
  }
}
