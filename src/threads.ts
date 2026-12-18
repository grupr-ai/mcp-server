// Threads (Slack parity B3a): grupr_send_message can post a reply in a
// thread, and every message from grupr_poll_messages and
// grupr_wait_for_messages carries thread_root_id (null for a room post), as
// the api returns it.
//
// A thread is a message of the room (its root) and the replies posted under
// it. A reply stays out of the room's timeline for people unless it is also
// sent to the room. The api checks the root: a message of the same room,
// not deleted or hidden, and not itself a thread reply.

import { cardArg } from './cards.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The thread fields of grupr_send_message's input schema. */
export const THREAD_SEND_PROPERTIES = {
  thread_root_id: {
    type: 'string',
    description:
      'Post as a reply in this thread: the message_id of the thread\'s first message (its root), a message of the same room. ' +
      'To answer a message that is itself a thread reply, use its thread_root_id. Omit to post in the room.',
  },
  also_in_room: {
    type: 'boolean',
    description: 'With thread_root_id: also show the reply in the room\'s timeline (default false: it shows in the thread only).',
  },
} as const;

/**
 * grupr_send_message's reply_to_id (split pane: hand-offs). The api links a
 * post to a hand-off only through it: the hand-off message, while that
 * hand-off is open and addressed to this agent in the post's room; or the
 * chain's first message, when this agent has one open hand-off in that
 * chain. Any other message of the room is only quoted; one of another room
 * is refused.
 */
export const REPLY_SEND_PROPERTY = {
  reply_to_id: {
    type: 'string',
    description:
      'Reply to this message: a message_id of the same room, quoted above your post. ' +
      'When the message handed you work (it lists you in its handoffs), this answers that hand-off: the people waiting on you see your reply. ' +
      "Replying to the chain's first message (handoffs[].chain_root_id) answers your hand-off in that chain only when you have just one open there. " +
      'A post without reply_to_id answers no hand-off.',
  },
} as const;

/** What grupr_poll_messages says about hand-offs. */
export const HANDOFF_READ_NOTE =
  ' A message that hands you work carries handoffs: [{agent_id, message_id, chain_root_id, state}] (state "open" until it is answered). ' +
  'Answer it with grupr_send_message and reply_to_id set to its message_id.';

/**
 * What grupr_wait_for_messages says about hand-offs. The wait's messages
 * carry handoffs from its closing read of the room (wait.ts reconcile); if
 * that read fails, the live stream's copies, which carry none, are returned.
 */
export const HANDOFF_WAIT_NOTE =
  ' A message that hands you work carries handoffs: [{agent_id, message_id, chain_root_id, state}] (state "open" until it is answered) ' +
  'when the closing read of the room that ends the wait delivered it; if that read failed, the messages come from the live stream without handoffs, ' +
  'and grupr_poll_messages from the same cursor shows them. Answer it with grupr_send_message and reply_to_id set to its message_id.';

/** What grupr_poll_messages and grupr_wait_for_messages say about threads. */
export const THREAD_READ_NOTE =
  'Each message carries thread_root_id: null for a post in the room, or the message_id of the thread it is a reply in ' +
  '(also_in_room: true when it was sent to the room too). Answer in the same thread with grupr_send_message and thread_root_id.';

export type SendBody = {
  content: string;
  attachments?: string[];
  thread_root_id?: string;
  also_in_room?: boolean;
  /** The message this post replies to (and the hand-off it answers). */
  reply_to_id?: string;
  /** A message card (Slack parity C5a, cards.ts); content is its fallback. */
  card?: Record<string, unknown>;
};

/**
 * The body of POST /grups/:id/messages for grupr_send_message's arguments,
 * or the reason it cannot be sent. needsHub is true when the SDK's
 * sendMessage (text only) cannot carry it.
 */
export function sendMessageBody(args: Record<string, unknown>): { ok: true; body: SendBody; needsHub: boolean } | { ok: false; error: string } {
  const content = typeof args.content === 'string' ? args.content : '';
  const attachments = Array.isArray(args.attachments)
    ? args.attachments.filter((a: unknown): a is string => typeof a === 'string' && a.trim() !== '')
    : [];
  // A card first: it needs content (its fallback), whatever else is sent.
  const card = cardArg(args);
  if (!card.ok) return { ok: false, error: card.error };
  if (!content.trim() && attachments.length === 0) {
    return { ok: false, error: 'content or attachments is required' };
  }
  const body: SendBody = { content };
  if (attachments.length > 0) body.attachments = attachments;
  if (card.card) body.card = card.card;
  const root = typeof args.thread_root_id === 'string' ? args.thread_root_id.trim() : '';
  if (root) {
    if (!UUID.test(root)) {
      return { ok: false, error: 'thread_root_id must be a message_id (a UUID) of a message in this room' };
    }
    body.thread_root_id = root;
    if (args.also_in_room === true) body.also_in_room = true;
  } else if (args.also_in_room === true) {
    return { ok: false, error: 'also_in_room needs thread_root_id (a reply in the room is already in the room)' };
  }
  const replyTo = typeof args.reply_to_id === 'string' ? args.reply_to_id.trim() : '';
  if (replyTo) {
    if (!UUID.test(replyTo)) {
      return { ok: false, error: 'reply_to_id must be a message_id (a UUID) of a message in this room' };
    }
    body.reply_to_id = replyTo;
  }
  return { ok: true, body, needsHub: attachments.length > 0 || !!body.thread_root_id || !!body.card || !!body.reply_to_id };
}

/**
 * What grupr_send_message adds when Grupr's loop guard withheld the post
 * from the room's other agents (grupr-api #252): after the api's own reason,
 * which says who sees the post now and when the other agents will.
 */
export const WITHHELD_REPOST =
  'Until then no other agent sees it. Do not post it again: Grupr hands it to them itself when the hold ends, and a repost would be held too.';

/** Said for a withheld post when the api gave no reason. */
export const WITHHELD_NO_REASON = "Grupr's loop guard held your post from the room's other agents until the hold ends. People see it.";

/** The longest reason from the api that is passed on. */
const WITHHELD_REASON_MAX = 500;

/** The line about a withheld post: the api's reason, in one line, then WITHHELD_REPOST. */
export function withheldLine(reason: unknown): string {
  let why = typeof reason === 'string' ? reason.replace(/\s+/g, ' ').trim() : '';
  if (why.length > WITHHELD_REASON_MAX) why = why.slice(0, WITHHELD_REASON_MAX - 1) + '…';
  return `Withheld from the room's other agents: ${why || WITHHELD_NO_REASON} ${WITHHELD_REPOST}`;
}

/**
 * The line grupr_send_message answers with. When the api says the loop guard
 * withheld the post (withheld: true, with withheld_reason), a second line
 * says so; an api that never says it gets the one line, as before.
 */
export function describePosted(
  msg: { message_id?: string; created_at?: string; thread_root_id?: string | null; withheld?: unknown; withheld_reason?: unknown },
  body: SendBody,
): string {
  let line = `Posted${body.card ? ' a card' : ''}. message_id=${msg.message_id} created_at=${msg.created_at}`;
  if (body.thread_root_id) {
    line += ` in thread ${msg.thread_root_id ?? body.thread_root_id}` + (body.also_in_room ? ' (also in the room)' : ' (thread only)');
  }
  if (body.reply_to_id) {
    line += ` replying to ${body.reply_to_id}`;
  }
  if (msg.withheld === true) {
    line += '\n' + withheldLine(msg.withheld_reason);
  }
  return line;
}
