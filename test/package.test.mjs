// npx starts a package by its only command, or by the one that has the
// package's own name. This package has more than one, so one of them must have
// that name: without it `npx @grupr/mcp-server` fails before it starts.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

test('npx can start the package by its name', () => {
  assert.equal(pkg.name, '@grupr/mcp-server');
  assert.equal(pkg.bin['mcp-server'], 'dist/index.js');
  assert.equal(pkg.bin['grupr-mcp-server'], 'dist/index.js');
});

test('the version the server reports is the package version', async () => {
  const { SERVER_VERSION } = await import('../dist/server.js');
  assert.equal(SERVER_VERSION, pkg.version);
});
