// Ask a person in a room (delivery D3): grupr_ask and grupr_asks against a
// fake agent hub. Run: npm test (builds first).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inboxNote } from '../dist/inbox.js';
import { ASK_TOOLS, askHint, askNext, callAskTool, isAskTool } from '../dist/asks.js';

const ID = '7a1c2e3f-4b5d-4c6e-8f90-a1b2c3d4e5f6';
const ask = (extra = {}) => ({ id: ID, room_id: 'r1', status: 'open', question: 'Ship it?', options: [], person: { id: 'u1', name: 'Ann' }, agent: { id: 'a1', name: 'Bot', own: false }, ...extra });

function fakeHub(...responses) {
  const calls = [];
  const hubJSON = async (path, init = {}) => {
    calls.push({ path, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { hubJSON, calls };
}
const read = (r) => JSON.parse(r.content[0].text);

test('both tools carry a title and honest annotations', () => {
  assert.deepEqual(ASK_TOOLS.map((t) => t.name), ['grupr_ask', 'grupr_asks']);
  for (const t of ASK_TOOLS) {
    assert.ok(isAskTool(t.name));
    assert.equal(t.annotations.title, t.title);
  }
  assert.equal(ASK_TOOLS[0].annotations.readOnlyHint, false);
  assert.equal(ASK_TOOLS[1].annotations.readOnlyHint, true);
  assert.ok(!isAskTool('grupr_ask_owner'));
});

test('grupr_ask sends the person, the question and the options, and says to wait', async () => {
  const { hubJSON, calls } = fakeHub({ ask: ask({ options: ['Yes', 'No'] }) }, { ask: ask() });
  const r = read(await callAskTool('grupr_ask', { grupr_id: 'r1', person: '@ann', question: ' Ship it? ', options: ['Yes', 'No'] }, hubJSON));
  assert.deepEqual(calls[0], { path: '/grups/r1/asks', method: 'POST', body: { person: '@ann', question: 'Ship it?', options: ['Yes', 'No'] } });
  assert.equal(r.ask.id, ID);
  assert.match(r.next, /Do not ask again/);
  await callAskTool('grupr_ask', { grupr_id: 'r1', person: 'Ann', question: 'Why?' }, hubJSON);
  assert.deepEqual(calls[1].body, { person: 'Ann', question: 'Why?' }, 'no empty options');
});

test('grupr_ask with something missing asks the hub nothing', async () => {
  const { hubJSON, calls } = fakeHub();
  for (const args of [{}, { grupr_id: 'r1', person: 'Ann' }, { person: 'Ann', question: 'x' }, { grupr_id: 'r1', question: 'x' }, { withdraw: ID, question: 'x' }]) {
    assert.equal((await callAskTool('grupr_ask', args, hubJSON)).isError, true);
  }
  assert.equal((await callAskTool('grupr_asks', {}, hubJSON)).isError, true);
  assert.equal(calls.length, 0);
});

test('withdraw takes the question back', async () => {
  const { hubJSON, calls } = fakeHub({ ask: ask({ status: 'withdrawn' }) });
  const r = read(await callAskTool('grupr_ask', { withdraw: ID }, hubJSON));
  assert.deepEqual(calls[0], { path: `/asks/${ID}`, method: 'DELETE', body: undefined });
  assert.match(r.next, /Taken back/);
});

test('grupr_asks reads one question, or lists a room', async () => {
  const { hubJSON, calls } = fakeHub({ ask: ask() }, { asks: [ask()] });
  await callAskTool('grupr_asks', { ask_id: ID }, hubJSON);
  const list = read(await callAskTool('grupr_asks', { grupr_id: 'r1' }, hubJSON));
  assert.deepEqual(calls.map((c) => c.path), [`/asks/${ID}`, '/grups/r1/asks']);
  assert.equal(list.asks.length, 1);
});

test('an answer is worth what it is: only the owner\'s own answer is a yes', () => {
  const own = { id: 'a1', own: true };
  assert.match(askNext(ask({ status: 'answered', agent: own, answer: { linked_by: 'person' } })), /exactly what you asked, once/);
  assert.match(askNext(ask({ status: 'answered', answer: { linked_by: 'person' } })), /not your owner/);
  // The owner's post too, when the lead linked it: they answered something else.
  for (const agent of [own, { id: 'a1', own: false }]) {
    const next = askNext(ask({ status: 'answered', agent, answer: { linked_by: 'lead' } }));
    assert.match(next, /not a yes/);
    assert.doesNotMatch(next, /exactly what you asked/);
  }
  assert.match(askNext(ask({ status: 'expired' })), /closed without an answer/);
  assert.match(askNext(ask({ status: 'closed' })), /closed without an answer/);
});

test('the note on a tool result never shows a lead-linked "yes" as the owner\'s answer', () => {
  const item = (linked_by) => ({ id: 'i1', kind: 'ask_answer', relationship: 'owner', linked_by, text: 'yes', text_from: 'owner', ask_id: ID });
  const one = (linked_by) => JSON.parse(inboxNote({ items: [item(linked_by)] }).text).grupr_inbox.items[0];
  assert.deepEqual(one('lead'), { id: 'i1', kind: 'ask_answer', relationship: 'owner', linked_by: 'lead' });
  assert.equal(one('person').text, 'yes');
  // The short form, for an item that does not fit whole, says it too.
  const long = { ...item('lead'), message_id: 'm'.repeat(5000) };
  assert.equal(JSON.parse(inboxNote({ items: [long] }).text).grupr_inbox.items[0].linked_by, 'lead');
});

test('a refusal says what to do next', () => {
  assert.match(askHint(403, 'ask_not_allowed', 'Ann is not taking questions'), /another way/);
  assert.match(askHint(429, 'ask_limit', 'One question at a time'), /do not retry/);
  // The api's answer for a route it does not have: AGENT_ASKS_ENABLED off, or an older one.
  assert.match(askHint(404, 'not_found', 'This Grupr server has no such agent-hub address. The feature may be switched off here, or newer than this server.'), /does not take questions/);
  assert.equal(askHint(404, 'not_found', 'Ask not found.'), '');
});
