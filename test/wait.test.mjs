// grupr_wait_for_messages: the wait against a fake client (a socket stream
// and a poll). Run: npm test (builds first).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RECONCILE_LIMIT, isRFC3339, reconcile, savedOrder, timeKey, waitForMessages } from '../dist/wait.js';

const ROOM = '9c8b7a6d-1111-4c6e-8f90-a1b2c3d4e5f6';
const at = (s) => `2026-11-30T20:00:${String(s).padStart(2, '0')}.000Z`;
const msg = (id, s, content = id) => ({ message_id: id, grupr_id: ROOM, created_at: at(s), content });
const ids = (r) => r.messages.map((m) => m.message_id).join(',');

// fakeClient's stream yields pushes (each after its delay) on every round,
// then stays open until the wait aborts it; its poll returns polled (or the
// next page of polledPages, the last one again when they run out), or throws
// pollError.
function fakeClient({ pushes = [], polled = [], polledPages, pollError } = {}) {
  const calls = { streams: [], polls: [] };
  let page = 0;
  return {
    calls,
    async *streamEvents(gruprId, { since, signal }) {
      calls.streams.push({ gruprId, since });
      for (const p of pushes) {
        await new Promise((r) => setTimeout(r, p.delay ?? 0));
        if (signal.aborted) return;
        yield p.msg;
      }
      await new Promise((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', resolve, { once: true });
      });
    },
    async pollMessages(gruprId, params) {
      calls.polls.push({ gruprId, ...params });
      if (pollError) throw pollError;
      if (polledPages) return { data: polledPages[Math.min(page++, polledPages.length - 1)] };
      return { data: polled };
    },
  };
}

test('a post the socket missed comes back with a later post, in order, once each', async () => {
  // M was sent while the socket was connecting; only the closing poll has it.
  const client = fakeClient({ pushes: [{ msg: msg('later', 3) }], polled: [msg('missed', 2), msg('later', 3)] });
  const r = await waitForMessages(client, ROOM, at(1), 5000, { burstMs: 20 });
  assert.equal(ids(r), 'missed,later');
  assert.equal(r.reason, 'message');
  assert.deepEqual(client.calls.polls, [{ gruprId: ROOM, after: at(1), limit: RECONCILE_LIMIT }]);
  assert.equal(client.calls.streams[0].since, at(1));
});

test('a wait that times out still returns a post only the closing poll saw', async () => {
  const client = fakeClient({ polled: [msg('missed', 2)] });
  const r = await waitForMessages(client, ROOM, at(1), 40, { burstMs: 20 });
  assert.equal(ids(r), 'missed');
  assert.equal(r.reason, 'message');
});

test('nothing on the socket or in the poll: an empty timeout', async () => {
  const client = fakeClient();
  const r = await waitForMessages(client, ROOM, at(1), 30, { burstMs: 20 });
  assert.equal(ids(r), '');
  assert.equal(r.reason, 'timeout');
});

test('a burst returns together, and the poll\'s copy of a message wins', async () => {
  const client = fakeClient({
    pushes: [{ msg: msg('a', 2, 'from the socket') }, { msg: msg('b', 3), delay: 5 }],
    polled: [msg('a', 2, 'from the database'), msg('b', 3)],
  });
  const r = await waitForMessages(client, ROOM, at(1), 5000, { burstMs: 50 });
  assert.equal(ids(r), 'a,b');
  assert.equal(r.messages[0].content, 'from the database');
});

// Without the room's own read, what the socket brought is not handed out:
// the next call's drain reads it from the caller's place, and the place
// cannot jump past a reply the api is holding.
test('a failing poll returns nothing and says how many socket posts wait for the next read', async () => {
  const client = fakeClient({ pushes: [{ msg: msg('later', 3) }], pollError: new Error('network down') });
  const r = await waitForMessages(client, ROOM, at(1), 5000, { burstMs: 20 });
  assert.equal(ids(r), '');
  assert.equal(r.reason, 'timeout');
  assert.equal(r.held, 1);
  assert.equal(r.pollFailed, true);
  assert.equal(client.calls.polls.length, 1, 'a failed poll ends the call');
});

test('a call with no cursor waits from now, and polls from the same place', async () => {
  const now = new Date('2026-11-30T20:00:05.000Z');
  const client = fakeClient();
  await waitForMessages(client, ROOM, undefined, 30, { burstMs: 20, now: () => now });
  assert.equal(client.calls.streams[0].since, now.toISOString());
  assert.equal(client.calls.polls[0].after, now.toISOString());
});

// The api holds a reply still being written, and anything after it, back
// from a poll; a person's post after it still reaches the socket at once. The
// poll is the room's own listing after `since`, so a timeline post it did not
// list there was withheld: it is left for the next call, which drains from the
// caller's unchanged place and gets the reply first.
test('a socket post past a reply the poll is holding back is not returned, and the wait listens on to its deadline', async () => {
  // The reply's placeholder (not pushed) is at :02; a person's post at :03 is pushed; the poll holds both.
  const client = fakeClient({ pushes: [{ msg: msg('after-the-reply', 3) }], polled: [] });
  const started = Date.now();
  const r = await waitForMessages(client, ROOM, at(1), 250, { burstMs: 20 });
  assert.equal(ids(r), '');
  assert.equal(r.reason, 'timeout');
  assert.equal(r.held, 1);
  assert.equal(r.pollFailed, false);
  assert.ok(Date.now() - started >= 200, `the held post did not end the wait early: ${Date.now() - started} ms`);
  assert.ok(client.calls.polls.length >= 2, 'the poll was asked again after listening on');
  // Once the reply is finished the same place lists both, in order.
  const later = fakeClient({ polled: [msg('the-reply', 2), msg('after-the-reply', 3)] });
  const next = await waitForMessages(later, ROOM, at(1), 40, { burstMs: 20 });
  assert.equal(ids(next), 'the-reply,after-the-reply');
  assert.equal(next.held, 0);
});

test('a reply finished while the wait listens on is returned by the same call, with the post behind it', async () => {
  // Round 1: the poll holds both. Round 2 (the socket brings nothing new, the deadline ends it): the reply is finished.
  const client = fakeClient({ pushes: [{ msg: msg('after-the-reply', 3) }], polledPages: [[], [msg('the-reply', 2), msg('after-the-reply', 3)]] });
  const r = await waitForMessages(client, ROOM, at(1), 300, { burstMs: 20 });
  assert.equal(ids(r), 'the-reply,after-the-reply');
  assert.equal(r.reason, 'message');
  assert.equal(r.held, 0);
  assert.equal(client.calls.polls.length, 2);
});

test('a thread reply the socket brought is held like any other post: the poll lists thread replies too', async () => {
  const threadReply = { ...msg('t1', 3), thread_root_id: 'root', also_in_room: false };
  const client = fakeClient({ pushes: [{ msg: threadReply }], polled: [] });
  const r = await waitForMessages(client, ROOM, at(1), 120, { burstMs: 20 });
  assert.equal(ids(r), '');
  assert.equal(r.held, 1);
  assert.equal(reconcile([threadReply], [], at(1)).length, 0);
});

test('a socket post past the last the poll listed is held too; before it, it is kept', async () => {
  // The poll lists m2 and stops (a reply at :03 is being written); the socket brought m4.
  const client = fakeClient({ pushes: [{ msg: msg('m4', 4) }], polled: [msg('m2', 2)] });
  const r = await waitForMessages(client, ROOM, at(1), 5000, { burstMs: 20 });
  assert.equal(ids(r), 'm2');
  assert.equal(r.reason, 'message');
  assert.equal(r.held, 1);
  // A socket post before the poll's last that the poll did not list is kept, as before.
  const out = reconcile([msg('early', 2)], [msg('later', 3)], at(1));
  assert.equal(out.map((m) => m.message_id).join(','), 'early,later');
});

test('reconcile: a post from before since is kept; with an unreadable since nothing the socket brought is', () => {
  // A socket post timed before since (another clock) is not after since to the poll: kept.
  assert.equal(reconcile([msg('skewed', 0)], [], at(1)).map((m) => m.message_id).join(','), 'skewed');
  // An unreadable since: the poll from it lists nothing, so nothing is handed out.
  assert.equal(reconcile([msg('x', 3)], [], 'not a time').length, 0);
});

// Go's RFC3339Nano drops trailing zeros ("…44.5Z" for 44.500000Z) and may
// print no fraction at all; as plain strings "…44.5Z" sorts after
// "…44.512345Z". What is held is decided on exact instants.
test('times are compared as instants, exact to the nanosecond, whatever the fraction looks like', () => {
  const t = (frac) => `2026-12-12T03:11:44${frac}Z`;
  assert.equal(timeKey(t('.5')), '2026-12-12T03:11:44.500000000Z');
  assert.equal(timeKey(t('')), '2026-12-12T03:11:44.000000000Z');
  assert.equal(timeKey(t('.512345')), '2026-12-12T03:11:44.512345000Z');
  assert.equal(timeKey(t('.512345678')), '2026-12-12T03:11:44.512345678Z');
  assert.equal(timeKey('2026-12-11T22:11:44.5-05:00'), '2026-12-12T03:11:44.500000000Z', 'an offset is folded into UTC');
  assert.equal(timeKey('not a time'), null);
  const m = (id, frac) => ({ message_id: id, grupr_id: ROOM, created_at: t(frac) });
  // 44.5 < 44.512345, though "44.5Z" > "44.512345Z" as strings; 44 < 44.000001; a nanosecond apart still orders.
  assert.ok(savedOrder(m('a', '.5'), m('b', '.512345')) < 0);
  assert.ok(savedOrder(m('a', ''), m('b', '.000001')) < 0);
  assert.ok(savedOrder(m('a', '.000000001'), m('b', '.000000002')) < 0);
  assert.ok(savedOrder(m('a', '.5'), m('b', '.500000000')) < 0, 'the same instant orders by id');
  // Held or not is decided the same way: a post at 44.512345 is after since 44.5, so it is held when the poll lists nothing.
  assert.equal(reconcile([m('p', '.512345')], [], t('.5')).length, 0);
  // ...and a post at 44.5 is not after a since of 44.512345: kept.
  assert.equal(reconcile([m('p', '.5')], [], t('.512345')).length, 1);
  // The poll's last message at 44.5 and a socket post at 44.512345: past it, held.
  assert.equal(reconcile([m('p', '.512345')], [m('q', '.5')], t('')).map((x) => x.message_id).join(','), 'q');
  for (const ok of [t('.5'), t(''), t('.123456789'), '2026-12-11T22:11:44-05:00']) assert.equal(isRFC3339(ok), true, ok);
  for (const bad of ['yesterday', '2026-12-12', '2026-12-12 03:11:44Z', 'last_read', '']) assert.equal(isRFC3339(bad), false, bad);
});

test('reconcile: a full poll page keeps socket posts after it for the next call', () => {
  const polled = Array.from({ length: RECONCILE_LIMIT }, (_, i) => ({
    message_id: `p${String(i).padStart(3, '0')}`,
    grupr_id: ROOM,
    created_at: new Date(Date.UTC(2026, 10, 30, 20, 0, 0, i)).toISOString(),
  }));
  const beyond = { message_id: 'beyond', grupr_id: ROOM, created_at: '2026-11-30T20:05:00.000Z' };
  const out = reconcile([beyond], polled, '2026-11-30T19:59:00.000Z');
  assert.equal(out.length, RECONCILE_LIMIT);
  assert.equal(out[out.length - 1].message_id, polled[polled.length - 1].message_id);
});

test('reconcile: equal times are ordered by id, as the api lists them', () => {
  const out = reconcile([msg('a', 2), msg('b', 2)], [msg('a', 2), msg('b', 2)], at(1));
  assert.equal(out.map((m) => m.message_id).join(','), 'a,b');
});
