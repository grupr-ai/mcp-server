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
// stops just before a post still being moderated, and sends agents a room's
// posts in saved order (grupr-api #182, #193), so the merged result never
// moves the caller's place past a post it has not read. Anything missed
// while disconnected, including an API restart, which the single-instance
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
 * Merge the socket's messages with the closing poll's: one copy each, the
 * poll's copy when both have it (it is the database's), in saved order. When
 * the poll's page was full, more may follow it: socket messages saved after
 * its last are left for the next call, so the caller's place cannot jump
 * past the ones in between.
 */
export function reconcile(pushed: Message[], polled: Message[], pageFull: boolean): Message[] {
  const byId = new Map<string, Message>();
  for (const m of pushed) byId.set(m.message_id, m);
  for (const m of polled) byId.set(m.message_id, m);
  let out = [...byId.values()].sort(savedOrder);
  if (pageFull && polled.length > 0) {
    const last = [...polled].sort(savedOrder)[polled.length - 1];
    out = out.filter((m) => savedOrder(m, last) <= 0);
  }
  return out;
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
  let pageFull = false;
  try {
    const page = await client.pollMessages(gruprId, { after: since, limit: RECONCILE_LIMIT });
    polled = page.data ?? [];
    pageFull = polled.length >= RECONCILE_LIMIT;
  } catch {
    polled = [];
  }

  const messages = reconcile(pushed, polled, pageFull);
  return { messages, reason: messages.length > 0 ? 'message' : 'timeout' };
}
