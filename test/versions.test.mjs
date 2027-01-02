// One release, one version. package.json decides it, and every other file in
// this repository that names the current version is listed here. A release that
// misses one points people at a package that npm does not have.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url);
const text = (path) => readFileSync(new URL(path, root), 'utf8');
const json = (path) => JSON.parse(text(path));
const { version, bin } = json('package.json');

const CODEX = 'claude-code-plugin/skills/bridge/templates/codex/config.toml';

/** The versions each file names, in a place where it means the current one. */
const NAMED = {
  'package-lock.json': () => [json('package-lock.json').version, json('package-lock.json').packages[''].version],
  'src/server.ts': () => found('src/server.ts', /SERVER_VERSION = '([^']+)'/g),
  'claude-code-plugin/connector/grupr-mcp-server.mjs': () => found('claude-code-plugin/connector/grupr-mcp-server.mjs', /SERVER_VERSION = "([^"]+)"/g),
  'server.json': () => [json('server.json').version, ...json('server.json').packages.map((p) => p.version)],
  'gemini-extension.json': () => [json('gemini-extension.json').version],
  'README.md': () => [...found('README.md', /\*\*Version\*\*: (\d+\.\d+\.\d+)/g), ...found('README.md', /^- `([^`]+)` - current\. /gm)],
  'docs/codex.md': () => [...found('docs/codex.md', /Needs `@grupr\/mcp-server` (\d+\.\d+\.\d+) or newer/g), ...pins('docs/codex.md')],
  'docs/cursor.md': () => [...found('docs/cursor.md', /Needs `@grupr\/mcp-server` (\d+\.\d+\.\d+) or newer/g), ...pins('docs/cursor.md')],
  [CODEX]: () => pins(CODEX),
};
/** How many each file names: a place that is gone or reworded must not pass unseen. */
const COUNTS = { 'package-lock.json': 2, 'server.json': 2, 'README.md': 2, 'docs/codex.md': 2, 'docs/cursor.md': 2 };

function found(path, pattern) {
  return [...text(path).matchAll(pattern)].map((m) => m[1]);
}
function pins(path) {
  return found(path, /@grupr\/mcp-server@(\d+\.\d+\.\d+)/g);
}

test('every file that names the current version names the one in package.json', () => {
  for (const [path, versions] of Object.entries(NAMED)) {
    assert.deepEqual(versions(), Array(COUNTS[path] ?? 1).fill(version), path);
  }
});

test('no other file pins a version of the package', () => {
  const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  const pinning = files.filter((path) => pins(path).length > 0).sort();
  assert.deepEqual(pinning, [CODEX, 'docs/codex.md', 'docs/cursor.md'], 'list a new one in NAMED');
});

test('the command the pages start is one the package has', () => {
  assert.equal(bin['grupr-mcp-server'], 'dist/index.js');
  for (const path of ['docs/codex.md', 'docs/cursor.md']) assert.ok(text(path).includes(`"-y", "-p", "@grupr/mcp-server@${version}", "grupr-mcp-server"`), path);
});

// The plugin has a version of its own, and Claude Code updates an installed
// plugin only when that one changes. So a new connector needs a new plugin
// version: change both here, together. So does a change to the plugin alone,
// such as 0.3.0, which added the bridge skill.
test('the plugin gets a new version with each new connector', () => {
  assert.deepEqual({ plugin: json('claude-code-plugin/.claude-plugin/plugin.json').version, connector: version }, { plugin: '0.3.0', connector: '0.27.0' });
});
