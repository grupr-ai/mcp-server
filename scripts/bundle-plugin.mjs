/**
 * Builds the connector into the Claude Code plugin as one file, with the
 * licences of the packages inside it. Run it after any change to src/ or to
 * the dependencies, and commit what it writes:
 *
 *   npm run bundle:plugin
 *
 * The plugin starts that file with plain node: nothing is downloaded, and
 * nothing is looked up in the project that Claude Code has open. The tests
 * build it again and fail when the committed file differs.
 */

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Path in the repository -> content. */
export async function bundle() {
  const { outputFiles, metafile } = await build({
    absWorkingDir: repo,
    entryPoints: ['src/index.ts'],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    charset: 'utf8',
    legalComments: 'none', // The whole licences are in the file beside it.
    // ws looks for two optional native packages; they are not part of this, so it must not look.
    define: { 'process.env.WS_NO_BUFFER_UTIL': '"1"', 'process.env.WS_NO_UTF_8_VALIDATE': '"1"' },
    minifySyntax: true, // Drops the code behind those two.
    banner: {
      js: '// Built from src/ by "npm run bundle:plugin". Do not edit.\nimport { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);',
    },
    outfile: 'claude-code-plugin/connector/grupr-mcp-server.mjs',
  });

  const [output] = Object.values(metafile.outputs);
  const outside = output.imports.map((i) => i.path).filter((p) => !builtinModules.includes(p.replace(/^node:/, '')));
  if (outside.length > 0) throw new Error(`The connector would load these when it runs: ${outside.join(', ')}`);

  return {
    'claude-code-plugin/connector/grupr-mcp-server.mjs': outputFiles[0].text.replace(/^#!.*\n/, ''),
    'claude-code-plugin/connector/LICENSES.txt': licences(Object.keys(output.inputs)),
  };
}

function licences(inputs) {
  const folders = new Set(inputs.map((i) => i.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0]).filter(Boolean));
  const packages = [...folders].map((folder) => {
    const { name, version, license } = JSON.parse(readFileSync(join(repo, folder, 'package.json'), 'utf8'));
    const file = readdirSync(join(repo, folder)).find((f) => /^licen[cs]e/i.test(f));
    const text = file ? readFileSync(join(repo, folder, file), 'utf8').replace(/\r\n/g, '\n').trim() : 'The package comes without a licence file.';
    return { title: `${name} ${version} (${license})`, text };
  });
  packages.sort((a, b) => (a.title < b.title ? -1 : 1));
  return ['The connector in this folder contains these packages.', ...packages.map((p) => `${'-'.repeat(72)}\n${p.title}\n\n${p.text}`)].join('\n\n') + '\n';
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  for (const [path, text] of Object.entries(await bundle())) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
    console.log(`${path}  ${Math.round(text.length / 1024)} KB`);
  }
}
