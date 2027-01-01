// Directories read files in the root of this repository: server.json (the MCP
// Registry), glama.json (Glama) and gemini-extension.json (the Gemini CLI
// gallery). Nothing else notices when one of them stops being true, so every
// value in them that the code also decides is compared with the code here.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const text = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const json = async (path) => JSON.parse(await text(path));
const dist = (file) => fileURLToPath(new URL(`../dist/${file}`, import.meta.url));

/** This process's environment without anything that configures the server. */
const cleanEnv = (extra = {}) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GRUPR|MCP)_/.test(name))),
  ...extra,
});

const pkg = await json('package.json');

/** Read by the local server, and left out of server.json on purpose. */
const DEPRECATED = ['GRUPR_API_KEY'];

/** What server.json's description may name, and the tools that make it true. */
const FEATURES = {
  rooms: ['grupr_rooms', 'grupr_join_room'],
  messages: ['grupr_poll_messages', 'grupr_send_message'],
  'Room Files': ['grupr_room_files', 'grupr_room_file_read'],
  'sandbox workspace': ['grupr_workspace_run', 'grupr_workspace_read'],
  routines: ['grupr_workspace_schedule', 'grupr_workspace_schedules'],
  mail: ['grupr_mail_send', 'grupr_mail_inbox'],
};

async function toolNames() {
  const { createServer } = await import('../dist/server.js');
  const [near, far] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(far);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(near);
  const { tools } = await client.listTools();
  await client.close();
  return tools.map((t) => t.name);
}

/** The address the hosted connector says it is, when nothing overrides it. */
async function hostedResource() {
  const child = spawn(process.execPath, [dist('http.js')], {
    env: cleanEnv({ MCP_PORT: '0', MCP_HOST: '127.0.0.1' }),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  try {
    let said = '';
    for await (const chunk of child.stderr) {
      said += chunk;
      const found = /\(resource ([^;\s]+);/.exec(said);
      if (found) return found[1];
    }
    throw new Error(`the hosted connector did not start: ${said}`);
  } finally {
    child.kill();
  }
}

test('server.json has the name and version of package.json', async () => {
  const server = await json('server.json');
  assert.equal(server.name, pkg.mcpName, 'the registry compares the name with mcpName in the npm package');
  assert.equal(server.version, pkg.version);
  assert.equal(server.websiteUrl, pkg.homepage);
  assert.equal(server.repository.url, pkg.repository.url.replace(/^git\+|\.git$/g, ''));
});

test('server.json lists the npm package, and clients can start it by its name', async () => {
  const { packages } = await json('server.json');
  assert.equal(packages.length, 1);
  const [npm] = packages;
  assert.equal(npm.registryType, 'npm');
  assert.equal(npm.identifier, pkg.name);
  assert.equal(npm.version, pkg.version);
  assert.deepEqual(npm.transport, { type: 'stdio' });
  assert.equal(pkg.bin[pkg.name.split('/')[1]], 'dist/index.js', 'npx starts the local server');
});

test('server.json lists the variables the local server reads', async () => {
  const read = new Set();
  for (const file of await readdir(new URL('../src/', import.meta.url))) {
    if (file === 'http.ts') continue; // the hosted connector's own settings
    for (const [, name] of (await text(`src/${file}`)).matchAll(/process\.env\.([A-Z0-9_]+)/g)) read.add(name);
  }
  const { packages } = await json('server.json');
  const listed = packages[0].environmentVariables;
  assert.deepEqual([...listed.map((v) => v.name), ...DEPRECATED].sort(), [...read].sort());

  const { BASE_URL } = await import('../dist/server.js');
  if (!process.env.GRUPR_BASE_URL) assert.equal(listed.find((v) => v.name === 'GRUPR_BASE_URL').default, BASE_URL);
});

test('the one required variable is the one the local server will not start without', async () => {
  const { packages } = await json('server.json');
  const required = packages[0].environmentVariables.filter((v) => v.isRequired);
  assert.deepEqual(required.map((v) => v.name), ['GRUPR_AGENT_TOKEN']);
  assert.equal(required[0].isSecret, true);

  const child = spawn(process.execPath, [dist('index.js')], { env: cleanEnv(), stdio: ['ignore', 'ignore', 'pipe'] });
  let said = '';
  child.stderr.on('data', (d) => (said += d));
  const [code] = await once(child, 'close');
  assert.equal(code, 1);
  assert.match(said, /^GRUPR_AGENT_TOKEN is not set/);
});

test('the hosted address is the one the connector answers for', async () => {
  const resource = await hostedResource();
  const { remotes } = await json('server.json');
  assert.deepEqual(remotes, [{ type: 'streamable-http', url: resource }]);
  const gemini = await json('gemini-extension.json');
  assert.deepEqual(gemini.mcpServers, { grupr: { httpUrl: resource } });
});

test('every feature the description names has its tools', async () => {
  const { description } = await json('server.json');
  assert.ok(description.length <= 100, 'the registry takes at most 100 characters');
  const named = description.replace(/\.$/, '').split(': ')[1].split(', ');
  const tools = await toolNames();
  for (const feature of named) {
    assert.ok(FEATURES[feature], `"${feature}" is not in this test's list: add it with the tools that do it`);
    for (const tool of FEATURES[feature]) assert.ok(tools.includes(tool), `${tool} is gone, and the description names ${feature}`);
  }
});

test('the README, which directories show, counts the tools there are', async () => {
  const count = (await toolNames()).length;
  const readme = await text('README.md');
  assert.equal(Number(/^(\d+) tools: /m.exec(readme)?.[1]), count);
});

test('gemini-extension.json has the version of package.json and the description of server.json', async () => {
  const gemini = await json('gemini-extension.json');
  assert.equal(gemini.version, pkg.version);
  assert.equal(gemini.description, (await json('server.json')).description);
});

test('glama.json names at least one maintainer by GitHub login', async () => {
  const { maintainers } = await json('glama.json');
  assert.ok(maintainers.length > 0);
  for (const login of maintainers) assert.match(login, /^[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}$/);
});
