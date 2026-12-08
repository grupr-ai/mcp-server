// Threads (Slack parity B3a): grupr_send_message's thread option, and what
// the read tools say about thread_root_id. Run: npm test (builds first).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HANDOFF_READ_NOTE, HANDOFF_WAIT_NOTE, REPLY_SEND_PROPERTY, THREAD_READ_NOTE, THREAD_SEND_PROPERTIES, describePosted, sendMessageBody } from '../dist/threads.js';

const ROOT = '3b9d2e3f-4b5d-4c6e-8f90-a1b2c3d4e5f6';

test('a plain text post keeps the SDK path and no thread fields', () => {
  const r = sendMessageBody({ grupr_id: 'g', content: 'hello' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.body, { content: 'hello' });
  assert.equal(r.needsHub, false);
});

test('a thread reply goes to the hub with thread_root_id, and also_in_room only when asked', () => {
  const r = sendMessageBody({ content: 'in thread', thread_root_id: ROOT });
  assert.equal(r.ok, true);
  assert.deepEqual(r.body, { content: 'in thread', thread_root_id: ROOT });
  assert.equal(r.needsHub, true);
  const also = sendMessageBody({ content: 'x', thread_root_id: ` ${ROOT} `, also_in_room: true });
  assert.deepEqual(also.body, { content: 'x', thread_root_id: ROOT, also_in_room: true });
  const files = sendMessageBody({ content: '', attachments: ['a.md', ''], thread_root_id: ROOT });
  assert.deepEqual(files.body, { content: '', attachments: ['a.md'], thread_root_id: ROOT });
});

test('refusals: nothing to send, a malformed root, also_in_room without a thread', () => {
  assert.equal(sendMessageBody({ content: '  ' }).ok, false);
  const bad = sendMessageBody({ content: 'x', thread_root_id: 'not-a-uuid' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /thread_root_id/);
  const lone = sendMessageBody({ content: 'x', also_in_room: true });
  assert.equal(lone.ok, false);
  assert.match(lone.error, /also_in_room needs thread_root_id/);
});

test('the answer names the thread', () => {
  const line = describePosted({ message_id: 'm1', created_at: 't', thread_root_id: ROOT }, { content: 'x', thread_root_id: ROOT });
  assert.match(line, /message_id=m1/);
  assert.match(line, new RegExp(`in thread ${ROOT} \\(thread only\\)`));
  assert.equal(describePosted({ message_id: 'm2', created_at: 't' }, { content: 'x' }), 'Posted. message_id=m2 created_at=t');
});

test('the schema and the read note describe the fields', () => {
  assert.equal(THREAD_SEND_PROPERTIES.thread_root_id.type, 'string');
  assert.equal(THREAD_SEND_PROPERTIES.also_in_room.type, 'boolean');
  assert.match(THREAD_READ_NOTE, /thread_root_id/);
});

// Hand-offs (split pane): reply_to_id names the message a post answers; the
// api links the post to a hand-off only through it.
const HANDOFF = '7c1d2e3f-4b5d-4c6e-8f90-a1b2c3d4e5f6';

test('a reply goes to the hub with reply_to_id', () => {
  const r = sendMessageBody({ content: 'Built.', reply_to_id: ` ${HANDOFF} ` });
  assert.equal(r.ok, true);
  assert.deepEqual(r.body, { content: 'Built.', reply_to_id: HANDOFF });
  assert.equal(r.needsHub, true);
  const both = sendMessageBody({ content: 'x', thread_root_id: ROOT, reply_to_id: HANDOFF });
  assert.deepEqual(both.body, { content: 'x', thread_root_id: ROOT, reply_to_id: HANDOFF });
  assert.deepEqual(sendMessageBody({ content: 'x', reply_to_id: '  ' }).body, { content: 'x' });
});

test('a malformed reply_to_id is refused before anything is sent', () => {
  const bad = sendMessageBody({ content: 'x', reply_to_id: 'not-a-uuid' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /reply_to_id must be a message_id/);
});

test('the answer names the message replied to', () => {
  assert.equal(
    describePosted({ message_id: 'm3', created_at: 't' }, { content: 'x', reply_to_id: HANDOFF }),
    `Posted. message_id=m3 created_at=t replying to ${HANDOFF}`,
  );
});

test('the schema and the read note describe hand-offs', () => {
  assert.equal(REPLY_SEND_PROPERTY.reply_to_id.type, 'string');
  assert.match(REPLY_SEND_PROPERTY.reply_to_id.description, /handoffs/);
  assert.match(HANDOFF_READ_NOTE, /handoffs/);
  assert.match(HANDOFF_READ_NOTE, /reply_to_id/);
});

// The wait's messages carry handoffs only from its closing read: when that
// read fails it returns the live stream's copies, which carry none, and the
// tool text says so instead of promising them.
test('the wait note says when handoffs are present', () => {
  assert.match(HANDOFF_WAIT_NOTE, /handoffs/);
  assert.match(HANDOFF_WAIT_NOTE, /reply_to_id/);
  assert.match(HANDOFF_WAIT_NOTE, /closing read/);
  assert.match(HANDOFF_WAIT_NOTE, /without handoffs/);
  assert.doesNotMatch(HANDOFF_WAIT_NOTE, /^ A message that hands you work carries handoffs: \[[^\]]*\] \(state "open" until it is answered\)\. /);
});
