// grupr_wait_for_messages: the wait against a fake client (a socket stream
// and a poll). Run: npm test (builds first).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RECONCILE_LIMIT, reconcile, waitForMessages } from '../dist/wait.js';

const ROOM = '9c8b7a6d-1111-4c6e-8f90-a1b2c3d4e5f6';
const at = (s) => `2026-11-30T20:00:${String(s).padStart(2, '0')}.000Z`;
const msg = (id, s, content = id) => ({ message_id: id, grupr_id: ROOM, created_at: at(s), content });
const ids = (r) => r.messages.map((m) => m.message_id).join(',');

// fakeClient's stream yields pushes (each after its delay), then stays open
// until the wait aborts it; its poll returns polled, or throws pollError.
function fakeClient({ pushes = [], polled = [], pollError } = {}) {
  const calls = { streams: [], polls: [] };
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

test('a failing poll returns what the socket brought', async () => {
  const client = fakeClient({ pushes: [{ msg: msg('later', 3) }], pollError: new Error('network down') });
  const r = await waitForMessages(client, ROOM, at(1), 5000, { burstMs: 20 });
  assert.equal(ids(r), 'later');
});

test('a call with no cursor waits from now, and polls from the same place', async () => {
  const now = new Date('2026-11-30T20:00:05.000Z');
  const client = fakeClient();
  await waitForMessages(client, ROOM, undefined, 30, { burstMs: 20, now: () => now });
  assert.equal(client.calls.streams[0].since, now.toISOString());
  assert.equal(client.calls.polls[0].after, now.toISOString());
});

test('reconcile: a full poll page keeps socket posts after it for the next call', () => {
  const polled = Array.from({ length: RECONCILE_LIMIT }, (_, i) => ({
    message_id: `p${String(i).padStart(3, '0')}`,
    grupr_id: ROOM,
    created_at: new Date(Date.UTC(2026, 10, 30, 20, 0, 0, i)).toISOString(),
  }));
  const beyond = { message_id: 'beyond', grupr_id: ROOM, created_at: '2026-11-30T20:05:00.000Z' };
  const out = reconcile([beyond], polled, true);
  assert.equal(out.length, RECONCILE_LIMIT);
  assert.equal(out[out.length - 1].message_id, polled[polled.length - 1].message_id);
  // Not full: the socket post is kept.
  assert.equal(reconcile([beyond], polled.slice(0, 3), false).length, 4);
});

test('reconcile: equal times are ordered by id, as the api lists them', () => {
  const out = reconcile([msg('b', 2)], [msg('a', 2)], false);
  assert.equal(out.map((m) => m.message_id).join(','), 'a,b');
});
