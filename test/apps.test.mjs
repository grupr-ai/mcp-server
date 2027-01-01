// Publishing an app to a room: grupr_room_app_write against a fake agent hub.
// What is refused before any call, the name and bytes the hub receives, what
// each answer says, and each refusal's next step. Run: npm test (builds first).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APP_TOOLS, MAX_APP_BYTES, appHint, appName, appProblem, callAppTool, isAppTool } from '../dist/apps.js';

const ROOM = '9c8b7a6d-1111-4c6e-8f90-a1b2c3d4e5f6';
const HTML = '<!doctype html><p>Hi</p>';

function fakeHub(...responses) {
  const calls = [];
  const hubJSON = async (path, init = {}) => {
    calls.push({ path, method: init.method || 'GET', headers: init.headers, body: init.body });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { hubJSON, calls };
}
const stored = (extra = {}) => ({ file_id: 'f1', name: 'dashboards/q3.app.html', size: 24, version: 1, ...extra });
const write = (args, hub) => callAppTool('grupr_room_app_write', { grupr_id: ROOM, name: 'dashboards/q3', html: HTML, ...args }, hub.hubJSON);

test('one tool with a title, honest annotations, and what the sandbox allows', () => {
  assert.deepEqual(APP_TOOLS.map((t) => t.name), ['grupr_room_app_write']);
  const [t] = APP_TOOLS;
  assert.ok(isAppTool(t.name));
  assert.ok(!isAppTool('grupr_room_doc_write'));
  assert.equal(t.title, t.annotations.title);
  // It can replace an app that is there, and the same HTML again changes nothing.
  assert.deepEqual(
    { ro: t.annotations.readOnlyHint, destructive: t.annotations.destructiveHint, idem: t.annotations.idempotentHint, open: t.annotations.openWorldHint },
    { ro: false, destructive: true, idem: true, open: false },
  );
  assert.deepEqual(t.inputSchema.required, ['grupr_id', 'name', 'html']);
  for (const want of [/512 KB/, /no web requests/, /cannot write, post or act/, /grupr\.readFile/, /grupr-app/, /No approval is needed/, /new version/]) {
    assert.match(t.description, want);
  }
});

test('the name gets .app.html, and a name that cannot be an app is null', () => {
  for (const [given, want] of [
    ['dashboards/q3', 'dashboards/q3.app.html'],
    ['q3.app.html', 'q3.app.html'],
    ['Q3.App.HTML', 'Q3.App.HTML'],
    ['q3.html', 'q3.app.html'],
    ['q3.htm', 'q3.app.html'],
    ['q3.app', 'q3.app.html'],
    [' /a\\b/q3 ', 'a/b/q3.app.html'],
    ['a / q3', 'a/q3.app.html'],
    // 200 bytes at most, the suffix among them.
    ['a'.repeat(191), `${'a'.repeat(191)}.app.html`],
    ['a'.repeat(192), null],
    ['é'.repeat(96), null],
    ['', null],
    ['   ', null],
    ['dashboards/', null],
    ['.app.html', null],
    ['a/.html', null],
    ['a//q3', null],
    ['../q3', null],
    ['a/./q3', null],
    ['a\nq3', null],
  ]) {
    assert.equal(appName(given), want, JSON.stringify(given));
  }
});

test('the limits: 512 KB in bytes, not empty, no NUL, a title of 120 characters, 20 files', () => {
  const manifest = (m) => `<!-- grupr-app ${JSON.stringify(m)} -->${HTML}`;
  const files = (n) => Array.from({ length: n }, (_, i) => `data/${i}.csv`);
  assert.equal(MAX_APP_BYTES, 512 * 1024);
  for (const good of [
    HTML,
    'a'.repeat(MAX_APP_BYTES),
    manifest({ title: 'é'.repeat(120), files: files(20) }),
    manifest({ title: `a${' '.repeat(200)}b` }), // Grupr joins runs of spaces before it counts.
    `<!-- an ordinary comment -->${HTML}`,
    `<!-- grupr-apps ${JSON.stringify({ files: files(21) })} -->${HTML}`,
    // Not well formed: Grupr says why, so it is sent.
    `<!-- grupr-app {"title": -->${HTML}`,
  ]) {
    assert.equal(appProblem(good), null, good.slice(0, 60));
  }
  assert.match(appProblem('a'.repeat(MAX_APP_BYTES + 1)), /512 KB/);
  assert.match(appProblem('é'.repeat(MAX_APP_BYTES / 2 + 1)), /512 KB/);
  assert.match(appProblem(' \n'), /empty/);
  assert.match(appProblem('a\0b'), /NUL/);
  assert.match(appProblem(manifest({ title: 'é'.repeat(121) })), /120 characters/);
  assert.match(appProblem(`\uFEFF\n${manifest({ files: files(21) })}`), /20 files/);
});

test('anything refused here reaches the hub with no call', async () => {
  const hub = fakeHub();
  for (const args of [{ grupr_id: '' }, { name: undefined }, { name: '../x' }, { name: 'agent-memory/x' }, { name: 'Agent-Memory/x' }, { html: undefined }, { html: 7 }, { html: 'a'.repeat(MAX_APP_BYTES + 1) }]) {
    const r = await write(args, hub);
    assert.equal(r.isError, true, JSON.stringify(args).slice(0, 80));
    assert.match(r.content[0].text, /Nothing was saved\.$/);
  }
  assert.equal(hub.calls.length, 0);
});

test('a new app: the HTML goes to Room Files as it is, and the answer says where it is and how people open it', async () => {
  const hub = fakeHub(stored());
  const html = '<!-- grupr-app {"title": "Q3 – café", "files": ["data/q3.csv"]} -->\n<p>“Hi” & 100%</p>';
  const r = await write({ name: 'dashboards/q3 & more', html }, hub);
  assert.deepEqual(hub.calls, [
    {
      path: `/grups/${ROOM}/files?name=${encodeURIComponent('dashboards/q3 & more.app.html')}`,
      method: 'PUT',
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
      body: html,
    },
  ]);
  assert.ok(!r.isError);
  const text = r.content[0].text;
  assert.match(text, /^Published the app dashboards\/q3\.app\.html in the room's Files \(version 1, 24 B, file_id f1\)\./);
  assert.match(text, /The room was told/);
  assert.match(text, /open Files in the room and click Open/);
  assert.match(text, /grupr_send_message/);
});

test('an app that was there gets a new version; the same HTML changes nothing and tells nobody', async () => {
  const hub = fakeHub(stored({ version: 3 }), stored({ version: 3, unchanged: true }));
  assert.match((await write({}, hub)).content[0].text, /^Updated the app dashboards\/q3\.app\.html in the room's Files \(version 3, /);
  const same = (await write({}, hub)).content[0].text;
  assert.match(same, /already holds exactly this HTML \(version 3, file_id f1\)/);
  assert.doesNotMatch(same, /was told/);
});

test('each refusal says what to do next, and nothing that is not so', () => {
  assert.match(appHint('app_manifest_invalid'), /very top/);
  for (const code of ['room_quota_exceeded', 'storage_allowance_used', 'overage_cap_reached', 'storage_full']) {
    assert.match(appHint(code), /Nothing was saved\. Do not retry/, code);
  }
  for (const code of ['unavailable', 'forbidden', 'server_error']) assert.equal(appHint(code), '', code);
});
