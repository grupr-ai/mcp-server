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
// Push is only ever the wake; what the call returns is reconciled with a
// read that is authoritative on its own. streamEvents drains the HTTP
// backlog after `since` and only then opens the socket and joins the room,
// so a post sent in that moment (the connect and join) reaches neither. On
// its own that post would only be late (the next call's drain returns it),
// unless a later post reaches the same call: the caller then waits again
// from the later post's created_at, and a poll after that never lists the
// earlier one. So once the socket part of the call ends, one poll from the
// call's own place (`since`) is merged into what arrived. The api's poll
// stops just before a post still being moderated and before a reply still
// being written (its finished text keeps the placeholder's created_at), and
// sends agents a room's posts in saved order (grupr-api #182, #193), so what
// the poll did not list after `since` was withheld on purpose: a socket post
// past that point is left for the next call (reconcile), and the caller's
// place never moves past a post it has not read. Anything missed while
// disconnected, including an API restart, which the single-instance
// in-process hub does not replay, is recovered the same way.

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
   * Socket messages left for the next call because the closing poll, which
   * listed the room after `since`, did not list them: the api is holding
   * them back (an earlier reply still being written, or a post ahead of
   * them still being checked), or its page was full before them.
   */
  held: number;
}

export interface WaitOptions {
  /** Burst window (tests shorten it). */
  burstMs?: number;
  /** The clock, for the place a call with no `after` waits from. */
  now?: () => Date;
}

/** Messages in the order a poll lists them: created_at, then message_id. */
export function savedOrder(a: Message, b: Message): number {
  if (a.created_at !== b.created_at) {
    return a.created_at < b.created_at ? -1 : 1;
  }
  return a.message_id.localeCompare(b.message_id);
}

/**
 * Whether a poll of the room's timeline lists this message at all: a post in
 * the room, or a thread reply also sent to the room. A reply kept to its
 * thread is never in the poll, so its absence there says nothing.
 */
function onTimeline(m: Message): boolean {
  const t = m as Message & { thread_root_id?: string | null; also_in_room?: boolean };
  return t.thread_root_id == null || t.also_in_room === true;
}

/**
 * Merge the socket's messages with the closing poll's: one copy each, the
 * poll's copy when both have it (it is the database's), in saved order.
 *
 * When the poll succeeded (pollOk), it is the database's own listing of the
 * room after `since`, and anything it did not list there was withheld: a
 * reply still being written and everything after it, a post still being
 * moderated and everything after it, or (a full page) more to follow. So a
 * timeline message only the socket brought, saved after the poll's last
 * message (or after `since`, when the poll listed nothing), is left for the
 * next call, which drains from the caller's unchanged place: the place can
 * never jump past the reply or post the api was holding. A thread-only reply
 * the poll never lists is kept, as is anything saved before the poll's last
 * message (the poll moved past it anyway). A failed poll keeps everything
 * the socket brought, as before.
 */
export function reconcile(pushed: Message[], polled: Message[], pollOk: boolean, since: string): Message[] {
  const byId = new Map<string, Message>();
  for (const m of pushed) byId.set(m.message_id, m);
  for (const m of polled) byId.set(m.message_id, m);
  const out = [...byId.values()].sort(savedOrder);
  if (!pollOk) return out;
  const listed = new Set(polled.map((m) => m.message_id));
  const last = polled.length > 0 ? [...polled].sort(savedOrder)[polled.length - 1] : null;
  const sinceMs = Date.parse(since);
  return out.filter((m) => {
    if (listed.has(m.message_id) || !onTimeline(m)) return true;
    if (last !== null) return savedOrder(m, last) <= 0;
    // An unparsable since (NaN) keeps everything, as a failed poll does.
    return !(Date.parse(m.created_at) > sinceMs);
  });
}

/**
 * Block until a message arrives after `after` (or now), or timeoutMs passes.
 * Returns the messages in saved order.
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
  const controller = new AbortController();
  const pushed: Message[] = [];
  let burstTimer: ReturnType<typeof setTimeout> | null = null;

  const deadline = setTimeout(() => controller.abort(), timeoutMs);

  try {
    for await (const msg of client.streamEvents(gruprId, {
      since,
      signal: controller.signal,
    })) {
      pushed.push(msg);
      // First hit starts a short window so a burst returns together.
      if (burstTimer === null) {
        burstTimer = setTimeout(() => controller.abort(), burstMs);
      }
    }
  } catch (err) {
    // A deliberate abort is how we stop the iterable; only a genuine
    // failure should surface to the caller.
    if (!controller.signal.aborted) throw err;
  } finally {
    clearTimeout(deadline);
    if (burstTimer !== null) clearTimeout(burstTimer);
  }

  // The closing poll. If it fails, what the socket brought is returned as
  // before; the next call's drain still reads from the caller's place.
  let polled: Message[] = [];
  let pollOk = false;
  try {
    const page = await client.pollMessages(gruprId, { after: since, limit: RECONCILE_LIMIT });
    polled = page.data ?? [];
    pollOk = true;
  } catch {
    polled = [];
  }

  const messages = reconcile(pushed, polled, pollOk, since);
  const kept = new Set(messages.map((m) => m.message_id));
  const held = pushed.filter((m) => !kept.has(m.message_id)).length;
  return { messages, reason: messages.length > 0 ? 'message' : 'timeout', held };
}
