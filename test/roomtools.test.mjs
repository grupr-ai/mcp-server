// Room tools (grupr-api #233): grupr_create_room and grupr_add_member against
// a fake agent hub. The key the connector derives, the wait for the owner's
// decision (fake timers), each refusal's hint, the link once it is made, and
// no token in anything the tools say. Run: npm test (builds first).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_ADDRESS_LEN,
  ROOM_POLL_MS,
  ROOM_TOOLS,
  ROOM_WAIT_MS,
  addMemberRequest,
  callRoomTool,
  createRoomBody,
  describeRoomRequest,
  isRoomTool,
  normalizeHandle,
  pendingSentence,
  roomToolHint,
  roomToolKey,
} from '../dist/roomtools.js';
import { refusalDetails } from '../dist/refusal.js';

const ROOM = '9c8b7a6d-1111-4c6e-8f90-a1b2c3d4e5f6';
const NEW_ROOM = '3b9d2e3f-4b5d-4c6e-8f90-a1b2c3d4e5f6';
const LINK = 'https://app.grupr.ai/join/agent#gja_' + 'A'.repeat(43);
const TOKEN = 'gat_' + 'S'.repeat(40);

// A fake hub: each call takes the next answer (an Error is thrown); when one
// answer is left it is repeated.
function fakeHub(responses) {
  const calls = [];
  const hubJSON = async (path, init = {}) => {
    calls.push({ path, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined });
    const next = responses.length > 1 ? responses.shift() : responses[0];
    if (next instanceof Error) throw next;
    return next;
  };
  return { hubJSON, calls };
}

const pending = (extra = {}) => ({ request: { request_id: 'rq-1', kind: 'room_create', action: 'create_room', status: 'pending', approval_id: 'ap-1', ...extra } });
const created = { request: { request_id: 'rq-1', kind: 'room_create', action: 'create_room', status: 'done', room: { id: NEW_ROOM, name: 'Launch plan', type: 'ai_workshop' } } };

// Runs a tool call under fake timers: lets every awaited answer settle, then
// moves the clock one poll on, until the call returns.
async function drive(t, promise) {
  let done = false;
  promise.then(
    () => (done = true),
    () => (done = true),
  );
  for (let i = 0; i < 40 && !done; i++) {
    await new Promise((r) => setImmediate(r));
    if (!done) t.mock.timers.tick(ROOM_POLL_MS);
  }
  return promise;
}

test('both tools are listed with a title, honest annotations and the descriptions the rulings need', () => {
  assert.deepEqual(
    ROOM_TOOLS.map((t) => t.name),
    ['grupr_create_room', 'grupr_add_member'],
  );
  for (const t of ROOM_TOOLS) {
    assert.ok(isRoomTool(t.name));
    assert.ok(t.title && t.annotations.title === t.title, `${t.name} title`);
    assert.deepEqual(
      { ro: t.annotations.readOnlyHint, destructive: t.annotations.destructiveHint, idem: t.annotations.idempotentHint, open: t.annotations.openWorldHint },
      { ro: false, destructive: false, idem: true, open: false },
      t.name,
    );
    assert.match(t.description, /approves each request/, t.name);
    assert.match(t.description, /"always allow" for this agent, which covers only creating a room and seating their own agents that are not built-in/, t.name);
    assert.match(t.description, /waits up to 45 seconds/, t.name);
    assert.match(t.description, /same arguments/, t.name);
    assert.ok(!('idempotency_key' in t.inputSchema.properties), `${t.name} exposes no key`);
  }
  assert.ok(!isRoomTool('grupr_rooms'));
  const [create, add] = ROOM_TOOLS;
  assert.match(create.description, /private and personal: your owner owns it, and only this agent is seated in it/);
  assert.deepEqual(create.inputSchema.properties.type.enum, ['ai_workshop', 'agent_hub']);
  assert.equal(create.inputSchema.properties.type.default, 'ai_workshop');
  assert.deepEqual(create.inputSchema.required, ['name']);
  assert.match(add.description, /a room of your owner's that this agent is seated in/);
  assert.match(add.description, /invited by an e-mail Grupr sends/);
  assert.match(add.inputSchema.properties.handle.description, /@name or name/);
  assert.deepEqual(add.inputSchema.required, ['grupr_id']);
});

test('the key is stable for the same arguments and differs for different ones', () => {
  const a = createRoomBody({ name: 'Launch plan', type: 'agent_hub', description: 'Q1' });
  assert.match(a.idempotency_key, /^rt1_[0-9a-f]{48}$/);
  assert.ok(a.idempotency_key.length <= 64, 'within the api limit');
  // The same arguments, as the api reads them: trimmed; the type defaulted.
  assert.equal(createRoomBody({ name: '  Launch plan ', type: 'agent_hub', description: 'Q1  ' }).idempotency_key, a.idempotency_key);
  assert.equal(createRoomBody({ name: 'Ops' }).idempotency_key, createRoomBody({ name: 'Ops', type: 'ai_workshop', description: '' }).idempotency_key);
  assert.deepEqual(createRoomBody({ name: 'Ops' }), { ...createRoomBody({ name: 'Ops', type: 'ai_workshop' }) });
  // Any argument changed: another key.
  const keys = new Set([
    a.idempotency_key,
    createRoomBody({ name: 'Launch plan 2', type: 'agent_hub', description: 'Q1' }).idempotency_key,
    createRoomBody({ name: 'Launch plan', type: 'ai_workshop', description: 'Q1' }).idempotency_key,
    createRoomBody({ name: 'Launch plan', type: 'agent_hub', description: 'Q2' }).idempotency_key,
    createRoomBody({ name: 'Launch plan', type: 'agent_hub' }).idempotency_key,
  ]);
  assert.equal(keys.size, 5);
  // Fields cannot run into each other.
  assert.notEqual(createRoomBody({ name: 'a', description: 'b c' }).idempotency_key, createRoomBody({ name: 'a b', description: 'c' }).idempotency_key);

  // add_member: the room and the handle or address, as the api normalizes them.
  const m = addMemberRequest({ grupr_id: ROOM, handle: '@Scout' });
  assert.equal(m.body.handle, 'scout');
  assert.match(m.body.idempotency_key, /^rt1_[0-9a-f]{48}$/);
  for (const same of [{ grupr_id: ROOM, handle: 'scout' }, { grupr_id: ` ${ROOM.toUpperCase()} `, handle: ' @SCOUT ' }]) {
    assert.equal(addMemberRequest(same).body.idempotency_key, m.body.idempotency_key, JSON.stringify(same));
  }
  assert.notEqual(addMemberRequest({ grupr_id: ROOM, handle: 'scout2' }).body.idempotency_key, m.body.idempotency_key);
  assert.notEqual(addMemberRequest({ grupr_id: NEW_ROOM, handle: 'scout' }).body.idempotency_key, m.body.idempotency_key);
  const e = addMemberRequest({ grupr_id: ROOM, email: 'Ann@Example.com ' });
  assert.equal(e.body.email, 'ann@example.com');
  assert.equal(addMemberRequest({ grupr_id: ROOM, email: 'ann@example.com' }).body.idempotency_key, e.body.idempotency_key);
  assert.notEqual(e.body.idempotency_key, m.body.idempotency_key);
  // One tool's key never answers for the other's.
  assert.notEqual(roomToolKey('grupr_create_room', ['x']), roomToolKey('grupr_add_member', ['x']));
  assert.equal(normalizeHandle('@@x'), '@x', 'one @ is dropped, as the api does');
});

test('each tool sends its arguments and the key, and says what was done', async () => {
  const { hubJSON, calls } = fakeHub([created]);
  const res = await callRoomTool('grupr_create_room', { name: 'Launch plan', description: 'Q1' }, hubJSON);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    path: '/rooms',
    method: 'POST',
    body: { name: 'Launch plan', type: 'ai_workshop', description: 'Q1', idempotency_key: createRoomBody({ name: 'Launch plan', description: 'Q1' }).idempotency_key },
  });
  const text = res.content[0].text;
  assert.ok(text.includes(`"Launch plan" (grupr_id ${NEW_ROOM}) created`), text);
  assert.notEqual(res.isError, true);

  const seat = fakeHub([{ request: { request_id: 'rq-2', kind: 'room_member', action: 'seat_agent', status: 'done', auto_approved: true, room: { id: ROOM, name: 'Ops' }, agent: { id: 'a2', handle: 'scout' } } }]);
  const seated = await callRoomTool('grupr_add_member', { grupr_id: ROOM.toUpperCase(), handle: '@Scout' }, seat.hubJSON);
  assert.equal(seat.calls[0].path, `/rooms/${ROOM}/members`);
  assert.deepEqual(Object.keys(seat.calls[0].body).sort(), ['handle', 'idempotency_key']);
  assert.equal(seated.content[0].text, `Seated @scout in "Ops" (grupr_id ${ROOM}).`);

  const mail = fakeHub([{ request: { request_id: 'rq-3', kind: 'room_member', action: 'email_invite', status: 'done', room: { id: ROOM, name: 'Ops' }, email: 'ann@example.com' } }]);
  const invited = await callRoomTool('grupr_add_member', { grupr_id: ROOM, email: 'ann@example.com' }, mail.hubJSON);
  assert.deepEqual(Object.keys(mail.calls[0].body).sort(), ['email', 'idempotency_key']);
  assert.match(invited.content[0].text, /^Invited: Grupr e-mails ann@example\.com an invite to "Ops"/);
});

test('add_member refuses before asking Grupr when the arguments name no one, or two', async () => {
  const { hubJSON, calls } = fakeHub([created]);
  const long = 'a'.repeat(MAX_ADDRESS_LEN - '@example.com'.length + 1) + '@example.com';
  assert.equal(long.length, 255);
  for (const args of [{ grupr_id: ROOM }, { grupr_id: ROOM, handle: 'scout', email: 'a@b.co' }, { grupr_id: ROOM, handle: '@', email: '  ' }, { handle: 'scout' }, { grupr_id: ROOM, email: long }]) {
    const res = await callRoomTool('grupr_add_member', args, hubJSON);
    assert.equal(res.isError, true, JSON.stringify(args));
  }
  assert.equal(calls.length, 0);
  assert.match((await callRoomTool('grupr_add_member', { grupr_id: ROOM, email: long }, hubJSON)).content[0].text, /at most 254 characters/);
  // 254, the api's limit, is sent.
  const ok = addMemberRequest({ grupr_id: ROOM, email: ` ${long.slice(1)} ` });
  assert.equal(ok.body.email.length, MAX_ADDRESS_LEN);
  assert.equal(ROOM_TOOLS[1].inputSchema.properties.email.maxLength, MAX_ADDRESS_LEN);
});

test('the wait returns as soon as the request settles', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const { hubJSON, calls } = fakeHub([pending(), pending(), created]);
  const res = await drive(t, callRoomTool('grupr_create_room', { name: 'Launch plan' }, hubJSON));
  assert.equal(calls.length, 3);
  assert.equal(Date.now(), 2 * ROOM_POLL_MS, 'asked at 0, 5 and 10 seconds');
  assert.ok(new Set(calls.map((c) => c.body.idempotency_key)).size === 1, 'every ask carries the same key');
  assert.ok(res.content[0].text.includes(NEW_ROOM), res.content[0].text);
});

test('the wait stops at 45 seconds and says the owner has been asked', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  assert.equal(ROOM_WAIT_MS, 45_000);
  assert.equal(ROOM_POLL_MS, 5_000);
  const { hubJSON, calls } = fakeHub([pending()]);
  const res = await drive(t, callRoomTool('grupr_create_room', { name: 'Launch plan' }, hubJSON));
  assert.equal(Date.now(), ROOM_WAIT_MS, 'no ask after 45 seconds');
  assert.equal(calls.length, ROOM_WAIT_MS / ROOM_POLL_MS + 1, 'at 0, 5, ... 45 seconds');
  assert.equal(res.content[0].text, pendingSentence('grupr_create_room'));
  assert.equal(res.content[0].text, 'Your owner has been asked to approve this; call grupr_create_room again with the same arguments to get the result.');
  assert.notEqual(res.isError, true);
});

test('a failure while waiting ends the wait with the request pending; the first refusal propagates', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const { hubJSON, calls } = fakeHub([pending(), new Error('socket hang up'), created]);
  const res = await drive(t, callRoomTool('grupr_create_room', { name: 'Launch plan' }, hubJSON));
  assert.equal(calls.length, 2);
  assert.equal(res.content[0].text, pendingSentence('grupr_create_room'));

  // Over the api's rate limit while waiting (120 a minute per agent): stop, and say the owner has been asked.
  const limited = Object.assign(new Error('Too many requests; retry after 12s'), { status: 429, code: 'rate_limited' });
  const busy = fakeHub([pending(), pending(), limited, created]);
  const held = await drive(t, callRoomTool('grupr_create_room', { name: 'Launch plan' }, busy.hubJSON));
  assert.equal(busy.calls.length, 3, 'no ask after the 429');
  assert.equal(held.content[0].text, pendingSentence('grupr_create_room'));
  assert.notEqual(held.isError, true);
  assert.ok((60 * 1000) / ROOM_POLL_MS <= 12, 'one waiting call asks at most 12 times a minute');

  const refused = new Error('This agent has made 5 create-room requests in the last 24 hours, the most it may.');
  const second = fakeHub([refused]);
  await assert.rejects(() => callRoomTool('grupr_create_room', { name: 'Launch plan' }, second.hubJSON), refused);
  await assert.rejects(() => callRoomTool('grupr_create_room', { name: 'x' }, fakeHub([{ data: {} }]).hubJSON), /without a request/);
});

test('the link is surfaced once the request is done, never while it is pending', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const waiting = { request: { request_id: 'rq-4', kind: 'room_member', action: 'agent_link', status: 'pending', room: { id: ROOM, name: 'Ops' }, agent: { id: 'a9', handle: 'pixel' } } };
  const made = {
    request: { ...waiting.request, status: 'done', link: LINK, link_expires_at: '2026-12-15T12:00:00Z', message: 'Give this one-use link to that agent.' },
  };
  const { hubJSON, calls } = fakeHub([waiting, waiting, made]);
  const res = await drive(t, callRoomTool('grupr_add_member', { grupr_id: ROOM, handle: 'pixel' }, hubJSON));
  assert.equal(calls.length, 3);
  // The api requires a key for a link (it is returned only to the same key): every ask sends the same one.
  assert.ok(calls.every((c) => /^rt1_[0-9a-f]{48}$/.test(c.body.idempotency_key) && c.body.idempotency_key === calls[0].body.idempotency_key));
  const text = res.content[0].text;
  assert.ok(text.includes(LINK), text);
  assert.ok(text.includes('good until 2026-12-15T12:00:00Z'), text);
  assert.match(text, /Pass this link to the owner of @pixel: it works once, only for that agent/);

  const still = fakeHub([waiting]);
  const later = await drive(t, callRoomTool('grupr_add_member', { grupr_id: ROOM, handle: 'pixel' }, still.hubJSON));
  assert.ok(!later.content[0].text.includes('gja_'), later.content[0].text);
  assert.equal(later.content[0].text, pendingSentence('grupr_add_member'));
});

test('every settled status reads as a next step', () => {
  const tool = 'grupr_add_member';
  const room = { id: ROOM, name: 'Ops' };
  const cases = [
    [{ status: 'denied' }, /^Your owner declined this request\. Asking again with the same arguments returns the same answer for 24 hours\.$/],
    [{ status: 'expired' }, /The request expired; call again to ask once more\.$/],
    // Failed after the owner's yes, or a standing rule's: stands for 24 hours, with its reason.
    [
      { status: 'failed', approval_id: 'ap-1', reason: 'This room has too many active invite links.' },
      /^The request was approved but did not go through: This room has too many active invite links\. Asking again with the same arguments returns the same answer for 24 hours\.$/,
    ],
    [
      { status: 'failed', auto_approved: true, reason: 'The room is no longer one this agent can add members to.' },
      /^The request was approved but did not go through: The room is no longer one this agent can add members to\. Asking again with the same arguments returns the same answer for 24 hours\.$/,
    ],
    // Failed before any card was raised: gives way to a new request.
    [
      { status: 'failed', approval_id: null, auto_approved: false, reason: 'The approval card could not be raised.' },
      /^The request did not go through: The approval card could not be raised\. Calling again with the same arguments asks once more\.$/,
    ],
    [{ status: 'done', action: 'seat_built_in', room, agent: { handle: 'dot' } }, /^Seated @dot in "Ops"/],
    [{ status: 'done', action: 'seat_agent', room, agent: { handle: 'scout' }, already_in_room: true }, /^@scout was already in "Ops"/],
    [{ status: 'done', action: 'agent_link', room, agent: { handle: 'pixel' }, already_in_room: true }, /^@pixel is already in "Ops"/],
    [{ status: 'done', action: 'agent_link', room, agent: { handle: 'pixel' } }, /cannot be shown right now; call again with the same arguments later/],
    [{ status: 'done', action: 'agent_link', room, agent: { handle: 'pixel' }, message: 'The link was used, or has expired.' }, /^The link was used, or has expired\.$/],
  ];
  for (const [r, want] of cases) {
    assert.match(describeRoomRequest(tool, r), want, JSON.stringify(r));
  }
  // The api's pending message names an idempotency_key the agent does not have: not repeated.
  assert.equal(describeRoomRequest(tool, { status: 'pending', message: 'Call again with the same idempotency_key to read the result.' }), pendingSentence(tool));
});

test('each refusal code maps to its hint', () => {
  const caps = { used: 5, allowance: 5, unit: 'requests' };
  const table = [
    ['not_outside_agent', {}, /Only an outside agent/],
    ['owner_inactive', {}, /account is not active; do not retry/],
    ['email_unverified', {}, /verify their e-mail address/],
    ['agent_not_addable', {}, /built-in agent can never be added/],
    ['forbidden', {}, /can no longer act for its owner/],
    ['idempotency_mismatch', {}, /earlier, different request; tell your owner/],
    ['already_requested', { field: 'email' }, /Another of your owner's agents already asked for this; wait for your owner to decide it/],
    ['rate_limited', {}, /Wait as long as it says, then call again with the same arguments/],
    ['agent_joins_off', {}, /let agents join this room by link or request/],
    ['content_rejected', {}, /Choose a different name or description/],
    ['room_create_limit', caps, /That is 5 of 5 requests in the last 24 hours/],
    ['room_member_limit', { used: 20, allowance: 20, unit: 'requests' }, /That is 20 of 20 requests in the last 24 hours/],
    ['pending_limit', caps, /That is 5 of 5 requests waiting for your owner/],
    ['too_many_invites', {}, /invites to be accepted or to expire/],
    ['moderation_unavailable', {}, /same arguments in a minute/],
    ['unavailable', {}, /Try again later/],
    ['not_found', {}, /not found or not reachable/],
    ['validation_error', { field: 'name' }, /Fix name and call again/],
  ];
  for (const [code, details, want] of table) {
    const hint = roomToolHint(code, details);
    assert.match(hint, want, code);
    assert.ok(hint.startsWith(' ') && hint.trim().endsWith('.'), `${code}: one sentence after the refusal line`);
    assert.equal((hint.trim().match(/[.!?](\s|$)/g) || []).length, 1, `${code}: one sentence`);
  }
  // Never a guess at which of the room or the agent is missing.
  assert.match(roomToolHint('not_found'), /The room or the agent is not found or not reachable/);
  assert.match(roomToolHint('validation_error'), /Fix the arguments/);
  assert.match(roomToolHint('validation_error', { field: 'idempotency_key' }), /connector fault/);
  assert.match(roomToolHint('room_create_limit'), /more than 24 hours old/, 'without numbers it still says what to do');
  assert.equal(roomToolHint('something_else'), '');
  // The refusal envelope's numbers reach the hint as the api sends them.
  assert.deepEqual(refusalDetails({ code: 'pending_limit', message: 'm', used: 5, allowance: 5, unit: 'requests', field: '' }), caps);
  assert.deepEqual(refusalDetails({ code: 'validation_error', field: 'email', used: '5' }), { field: 'email' });
  assert.deepEqual(refusalDetails(undefined), {});
});

test('nothing the tools say prints a token, even one the hub sends back', async () => {
  const leaky = (r) => ({ request: { ...r, token: TOKEN, agent_token: TOKEN, agent: { handle: 'pixel', token: TOKEN } } });
  const answers = [
    leaky(created.request),
    leaky({ status: 'done', action: 'agent_link', room: { id: ROOM }, link: LINK }),
    leaky({ status: 'failed', reason: 'The agent or its owner can no longer do this.' }),
    leaky({ status: 'denied' }),
  ];
  for (const a of answers) {
    const { hubJSON } = fakeHub([a]);
    const res = await callRoomTool(a.request.action === 'create_room' ? 'grupr_create_room' : 'grupr_add_member', { name: 'x', grupr_id: ROOM, handle: 'pixel' }, hubJSON);
    assert.ok(!JSON.stringify(res).includes(TOKEN), JSON.stringify(res));
  }
  for (const code of ['forbidden', 'not_found', 'room_create_limit', 'validation_error']) {
    assert.ok(!roomToolHint(code, { used: 1, allowance: 5, unit: 'requests', field: 'name' }).includes('gat_'));
  }
});
