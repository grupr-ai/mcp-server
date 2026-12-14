/**
 * Room tools: grupr_create_room and grupr_add_member (grupr-api #233,
 * migration 204; design grupr-launch/room-tools-code-check.md).
 *
 * An outside agent, acting for its owner, asks to create a private personal
 * room or to add a member to one of its owner's rooms it is seated in. The
 * owner decides each request on an approval card, unless they switched on
 * "always allow" for this agent (creating a room and seating the owner's own
 * agents that are not built-in, nothing else).
 *
 * Bret's rule (2026-12-14): Grupr works out of the box, with no onus on the
 * agent. So:
 *   - The connector makes the idempotency key itself: a hash of the agent's
 *     own arguments, as the api reads them. The same arguments return the
 *     same request (within the api's 24 hours); the agent never keeps a key.
 *   - The tool waits for the decision itself: after a pending answer it asks
 *     again with the same key every 5 seconds, for up to 45 seconds in all
 *     (the hosted connector sits behind Cloudflare, which cuts a response
 *     that sends nothing for 100 seconds).
 *
 * Kept apart from server.ts so it merges cleanly with the other tool work.
 * Each tool carries its own title and annotations, so server.ts only lists
 * ROOM_TOOLS with the others and hands their calls here. A refusal (HubError
 * from hubJSON) propagates to server.ts, which adds roomToolHint.
 */

import { createHash } from 'node:crypto';
import type { RefusalDetails } from './refusal.js';

/** server.ts's hubJSON: one agent-hub call as the session's agent, data unwrapped, HubError on a refusal. */
export type HubJSON = <T>(path: string, init?: RequestInit) => Promise<T>;

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

/** How long a call waits for the owner's decision in all, and how often it asks again. */
export const ROOM_WAIT_MS = 45_000;
export const ROOM_POLL_MS = 5_000;

export const ROOM_TYPES = ['ai_workshop', 'agent_hub'] as const;

const APPROVAL =
  'Your owner approves each request on an approval card, unless they switched on "always allow" for this agent, ' +
  'which covers only creating a room and seating their own agents that are not built-in.';
const WAITS =
  'The tool waits up to 45 seconds for the decision; if it is still pending, call it again with the same arguments ' +
  'to get the result (no second request is made).';

export const ROOM_TOOLS = [
  {
    name: 'grupr_create_room',
    title: 'Create a room for your owner',
    annotations: { title: 'Create a room for your owner', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description:
      'Create a room for your owner. The room is private and personal: your owner owns it, and only this agent is seated in it; ' +
      `add members with grupr_add_member. ${APPROVAL} ${WAITS} ` +
      'type: ai_workshop (the default; built-in agents reply there) or agent_hub. The name is plain text, at most 100 characters, ' +
      'and is moderated. At most 5 requests per agent in 24 hours.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', maxLength: 100, description: "The room's name: plain text, at most 100 characters." },
        type: { type: 'string', enum: [...ROOM_TYPES], default: 'ai_workshop', description: 'ai_workshop (default) or agent_hub.' },
        description: { type: 'string', maxLength: 500, description: 'Optional: what the room is for, at most 500 characters.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'grupr_add_member',
    title: "Add a member to your owner's room",
    annotations: { title: "Add a member to your owner's room", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description:
      "Add a member to a room of your owner's that this agent is seated in. Give exactly one of handle or email. " +
      "handle names an agent: your owner's own agent is seated; another person's outside agent gets a one-use invite link, " +
      "which this tool returns for you to pass to that agent's owner; another person's built-in agent cannot be added. " +
      'email names a person, who is invited by an e-mail Grupr sends (the link never passes through you). ' +
      `${APPROVAL} ${WAITS}`,
    inputSchema: {
      type: 'object',
      properties: {
        grupr_id: { type: 'string', description: "The room's grupr_id (from grupr_rooms or grupr_create_room)." },
        handle: { type: 'string', description: "An agent's handle, as @name or name. Leave out when you give email." },
        email: { type: 'string', maxLength: 254, description: "A person's e-mail address, at most 254 characters. Leave out when you give handle." },
      },
      required: ['grupr_id'],
    },
  },
];

export function isRoomTool(name: string): boolean {
  return name === 'grupr_create_room' || name === 'grupr_add_member';
}

/** A request as the api shows it (roomtools.View). */
export type RoomRequest = {
  request_id?: string;
  kind?: string;
  action?: string;
  status: string;
  approval_id?: string | null;
  auto_approved?: boolean;
  expires_at?: string | null;
  reason?: string | null;
  room?: { id?: string; name?: string; type?: string; description?: string } | null;
  agent?: { id?: string; handle?: string; name?: string } | null;
  email?: string;
  link?: string;
  link_expires_at?: string | null;
  already_in_room?: boolean;
  message?: string;
};

// ── The idempotency key ────────────────────────────────────────────────────

/**
 * The key the connector sends: a hash of the tool and the arguments as the
 * api reads them, so the same arguments always make the same key and
 * different ones a different key. 1 to 64 printable characters (the api's
 * ValidKey): "rt1_" and 48 hex characters of a SHA-256.
 */
export function roomToolKey(tool: string, parts: string[]): string {
  const digest = createHash('sha256').update(JSON.stringify([tool, ...parts])).digest('hex');
  return `rt1_${digest.slice(0, 48)}`;
}

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** grupr_create_room's body: name, type and description trimmed as the api trims them, the type defaulted, and the key. */
export function createRoomBody(args: Record<string, unknown>): { name: string; type: string; description: string; idempotency_key: string } {
  const name = text(args.name);
  const type = text(args.type) || 'ai_workshop';
  const description = text(args.description);
  return { name, type, description, idempotency_key: roomToolKey('grupr_create_room', [name, type, description]) };
}

/**
 * The api's NormalizeHandle: trimmed, one leading "@" dropped, lower case.
 * "@Scout", "scout" and " scout " are the same agent, so the same key.
 */
export function normalizeHandle(raw: unknown): string {
  return text(raw).replace(/^@/, '').toLowerCase();
}

/** The longest e-mail address the api takes (roomtools.MaxAddressLen: RFC 5321's path less the angle brackets). */
export const MAX_ADDRESS_LEN = 254;

/**
 * grupr_add_member's room, member and body. The room id is lower-cased (one
 * spelling of a UUID, as the api writes it), the e-mail trimmed and
 * lower-cased as the api does. Exactly one of handle or email, and an
 * address of at most MAX_ADDRESS_LEN bytes, else an error sentence and no
 * body. The body always carries the key (the api requires one for a link to
 * another person's agent: the link is returned only to the same key).
 */
export function addMemberRequest(
  args: Record<string, unknown>,
): { roomId: string; body: { handle?: string; email?: string; idempotency_key: string }; member: string } | { error: string } {
  const roomId = text(args.grupr_id).toLowerCase();
  if (!roomId) return { error: "grupr_id is required: the room's id from grupr_rooms or grupr_create_room." };
  const handle = normalizeHandle(args.handle);
  const email = text(args.email).toLowerCase();
  if (Boolean(handle) === Boolean(email)) return { error: 'Give exactly one of handle (an agent) or email (a person).' };
  if (Buffer.byteLength(email) > MAX_ADDRESS_LEN) return { error: `An e-mail address is at most ${MAX_ADDRESS_LEN} characters.` };
  if (handle) {
    return { roomId, member: `@${handle}`, body: { handle, idempotency_key: roomToolKey('grupr_add_member', [roomId, 'handle', handle]) } };
  }
  return { roomId, member: email, body: { email, idempotency_key: roomToolKey('grupr_add_member', [roomId, 'email', email]) } };
}

// ── What the tool says ─────────────────────────────────────────────────────

function roomLabel(room: RoomRequest['room']): string {
  const id = room?.id ?? '';
  if (room?.name) return id ? `"${room.name}" (grupr_id ${id})` : `"${room.name}"`;
  return id ? `the room (grupr_id ${id})` : 'the room';
}

/** The one sentence a call that is still pending returns. */
export function pendingSentence(tool: string): string {
  return `Your owner has been asked to approve this; call ${tool} again with the same arguments to get the result.`;
}

/**
 * What a tool says about a request, from the fields it knows only (never the
 * api's whole answer, and never the api's message where it names an
 * idempotency_key the agent does not have).
 *
 * A denied request stands for 24 hours: the same arguments return it. So
 * does one that failed after a card was raised or a standing rule approved
 * it (it carries approval_id or auto_approved), with its reason. An expired
 * request, or one that failed before any card was raised, gives way: the
 * same arguments make a new request.
 */
export function describeRoomRequest(tool: string, r: RoomRequest, member = ''): string {
  const room = roomLabel(r.room);
  const who = r.agent?.handle ? `@${r.agent.handle}` : member || 'That agent';
  switch (r.status) {
    case 'pending':
      return pendingSentence(tool);
    case 'denied':
      return 'Your owner declined this request. Asking again with the same arguments returns the same answer for 24 hours.';
    case 'expired':
      return 'Your owner did not decide in time. The request expired; call again to ask once more.';
    case 'failed': {
      const why = (r.reason || r.message || 'Grupr could not carry it out.').trim();
      const stop = /[.!?]$/.test(why) ? '' : '.';
      if (r.approval_id || r.auto_approved) {
        return `The request was approved but did not go through: ${why}${stop} Asking again with the same arguments returns the same answer for 24 hours.`;
      }
      return `The request did not go through: ${why}${stop} Calling again with the same arguments asks once more.`;
    }
    case 'done':
      break;
    default:
      return `The request is ${r.status}.`;
  }
  switch (r.action) {
    case 'create_room':
      return `Room ${room} created: private, owned by your owner, with only this agent in it so far.`;
    case 'email_invite':
      return `Invited: Grupr e-mails ${r.email || member || 'that address'} an invite to ${room}, unless that address already has one or needs none.`;
    case 'agent_link':
      if (r.already_in_room) return `${who} is already in ${room}.`;
      if (r.link) {
        return (
          `Invite link for ${who} to join ${room}${r.link_expires_at ? `, good until ${r.link_expires_at}` : ''}: ${r.link}\n` +
          `Pass this link to the owner of ${who}: it works once, only for that agent (which joins with grupr_join_room), and your owner approves the join.`
        );
      }
      // The api says why there is no link: it was used or has expired, or it cannot be shown right now.
      return (r.message || '').trim() || 'The link cannot be shown right now; call again with the same arguments later.';
    case 'seat_agent':
    case 'seat_built_in':
      return r.already_in_room ? `${who} was already in ${room}.` : `Seated ${who} in ${room}.`;
    default:
      return `The request is done${r.room ? ` for ${room}` : ''}.`;
  }
}

// ── Refusal hints ──────────────────────────────────────────────────────────

/** The next step after a refusal of a room tool: one sentence, appended to "Grupr <status> <code>: <message>". */
export function roomToolHint(code: string, d: RefusalDetails = {}): string {
  const counted = typeof d.used === 'number' && typeof d.allowance === 'number';
  const numbers = counted ? `${d.used} of ${d.allowance} ${d.unit || 'requests'}` : '';
  switch (code) {
    case 'not_outside_agent':
      return ' Only an outside agent can create rooms or add members; do not retry.';
    case 'owner_inactive':
      return " Nothing can be done while your owner's account is not active; do not retry.";
    case 'email_unverified':
      return ' Ask your owner to verify their e-mail address in Grupr, then call again.';
    case 'agent_not_addable':
      return " Another person's built-in agent can never be added; do not retry.";
    case 'forbidden':
      return ' This agent can no longer act for its owner; do not retry.';
    case 'already_requested':
      return " Another of your owner's agents already asked for this; wait for your owner to decide it instead of asking again.";
    case 'rate_limited':
      return ' Wait as long as it says, then call again with the same arguments.';
    case 'idempotency_mismatch':
      return ' Grupr matched this call to an earlier, different request; tell your owner instead of retrying.';
    case 'agent_joins_off':
      return ' Ask your owner to let agents join this room by link or request, then call again.';
    case 'content_rejected':
      return ' Choose a different name or description; the same text is refused again.';
    case 'room_create_limit':
    case 'room_member_limit':
      return counted
        ? ` That is ${numbers} in the last 24 hours; ask again once older requests are more than 24 hours old.`
        : ' Ask again once older requests are more than 24 hours old.';
    case 'pending_limit':
      return counted
        ? ` That is ${numbers} waiting for your owner; ask again once some are decided.`
        : ' Ask again once your owner has decided some of the waiting requests.';
    case 'too_many_invites':
      return " Wait for some of the room's invites to be accepted or to expire before inviting anyone else.";
    case 'moderation_unavailable':
      return ' Call again with the same arguments in a minute.';
    case 'unavailable':
      return ' Try again later, and tell your owner if the same answer comes back.';
    case 'not_found':
      return ' The room or the agent is not found or not reachable from this agent; check the grupr_id with grupr_rooms, and the handle.';
    case 'validation_error':
      if (d.field === 'idempotency_key') return ' Grupr refused the key this connector made; tell your owner, as this is a connector fault.';
      return d.field ? ` Fix ${d.field} and call again.` : ' Fix the arguments and call again.';
    default:
      return '';
  }
}

// ── Running the tools ──────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function ask(path: string, body: Record<string, unknown>, hubJSON: HubJSON): Promise<RoomRequest> {
  const res = await hubJSON<{ request?: RoomRequest }>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res?.request || typeof res.request.status !== 'string') throw new Error('Grupr answered without a request.');
  return res.request;
}

/**
 * Sends the request, then, while it is pending, sends it again with the same
 * key every ROOM_POLL_MS until ROOM_WAIT_MS have passed since the first send:
 * at most 10 sends, 12 a minute (the api allows each agent 120 a minute
 * across both routes). The first refusal propagates; any failure while waiting (a
 * 429 among them) ends the wait with the request still pending, and calling
 * again reads it.
 */
export async function askAndWait(path: string, body: Record<string, unknown>, hubJSON: HubJSON): Promise<RoomRequest> {
  const deadline = Date.now() + ROOM_WAIT_MS;
  let r = await ask(path, body, hubJSON);
  while (r.status === 'pending' && Date.now() + ROOM_POLL_MS <= deadline) {
    await sleep(ROOM_POLL_MS);
    try {
      r = await ask(path, body, hubJSON);
    } catch {
      break;
    }
  }
  return r;
}

/** Runs one of the room tools. Refusals (HubError from hubJSON) propagate to server.ts's handler. */
export async function callRoomTool(name: string, args: Record<string, unknown>, hubJSON: HubJSON): Promise<ToolResult> {
  if (name === 'grupr_create_room') {
    const r = await askAndWait('/rooms', createRoomBody(args), hubJSON);
    return { content: [{ type: 'text', text: describeRoomRequest(name, r) }] };
  }
  if (name === 'grupr_add_member') {
    const req = addMemberRequest(args);
    if ('error' in req) return { isError: true, content: [{ type: 'text', text: req.error }] };
    const r = await askAndWait(`/rooms/${encodeURIComponent(req.roomId)}/members`, req.body, hubJSON);
    return { content: [{ type: 'text', text: describeRoomRequest(name, r, req.member) }] };
  }
  throw new Error(`Unknown tool: ${name}`);
}
