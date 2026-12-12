// How a refusal from the api is printed: one stop at the end, never two, and
// no ": ." for an empty message. Run: npm test (builds first).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { endsWithStop, refusalLine } from '../dist/refusal.js';

test('a message that ends with a period, !, ?, …, : or a quoted stop gets no second stop', () => {
  for (const m of ['Not found.', 'No!', 'Which one?', 'Thinking…', 'Send one of:', 'Say "no."', "Say 'no.'", 'Say “no.”', 'Say ‘no?’', '(Not found.)', '[Gone!]']) {
    assert.equal(endsWithStop(m), true, m);
    assert.equal(refusalLine(404, 'invite_not_found', m), `Grupr 404 invite_not_found: ${m}`);
  }
});

test('a message with no stop at its end gets one period', () => {
  for (const m of ['Agent is not assigned to this grupr', 'Say "no"', 'Gone  ', 'HTTP 503']) {
    assert.equal(refusalLine(403, 'forbidden', m), `Grupr 403 forbidden: ${m.trim()}.`);
  }
  assert.equal(endsWithStop('Thinking...'), true, 'three periods are a stop');
  assert.equal(refusalLine(500, 'server_error', 'Thinking...'), 'Grupr 500 server_error: Thinking...');
});

test('an empty or missing message prints the status and code alone, no colon', () => {
  assert.equal(refusalLine(502, 'bad_gateway', ''), 'Grupr 502 bad_gateway');
  assert.equal(refusalLine(502, 'bad_gateway', '   '), 'Grupr 502 bad_gateway');
  assert.equal(refusalLine(502, 'bad_gateway', undefined), 'Grupr 502 bad_gateway');
  assert.equal(refusalLine(502, 'bad_gateway', null), 'Grupr 502 bad_gateway');
});
