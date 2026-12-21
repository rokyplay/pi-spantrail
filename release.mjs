import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from './build.mjs';
import manifest from './package.json' with { type: 'json' };

const root = import.meta.dirname;
const output = join(root, 'dist');
const name = `${manifest.name}-${manifest.version}`;
const archive = `${name}.tar.gz`;
const source = [
  '.gitignore', 'LICENSE', 'LICENSE.pi-dcp', 'NOTICE', 'README.md', 'package.json', 'package-lock.json',
  'build.mjs', 'release.mjs', 'smoke.test.mjs', 'upstream.mjs', 'extension.mjs', 'projection.mjs', 'units.mjs', 'readbacks.mjs',
];
const files = new Map();
const digest = data => createHash('sha256').update(data).digest('hex');
for (const path of source) files.set(path, await readFile(join(root, path)));
assert.ok(files.get('NOTICE').toString().startsWith(`${manifest.displayName} ${manifest.version}\n`));
const bundle = await build({ inspect(meta, inputs) {
  const prefix = 'node_modules/@pi-vault/pi-dcp/src/';
  for (const path of Object.keys(meta.inputs)) {
    assert.ok(source.includes(path) || (path.startsWith(prefix) && inputs.has(path.slice(prefix.length))), path);
  }
  for (const { path } of Object.values(meta.outputs)[0].imports) {
    assert.ok(isBuiltin(path) || Object.keys(manifest.peerDependencies).some(key => path === key || path.startsWith(`${key}/`)), path);
  }
  for (const [path, text] of inputs) files.set(`source/pi-dcp/src/${path}`, text);
} });
assert.ok((await readFile(join(output, 'index.js'))).equals(bundle), 'Rebuild and test before packing');
files.set('dist/index.js', bundle);
const vault = '@pi-vault/pi-dcp';
files.set('source/pi-dcp/package.json', `${JSON.stringify({ name: vault, version: manifest.devDependencies[vault], license: 'MIT' })}\n`);
files.set('source/pi-dcp/LICENSE', files.get('LICENSE.pi-dcp'));
const paths = [...files.keys()].sort();
files.set('SHA256SUMS', paths.map(path => `${digest(files.get(path))}  ${path}\n`).join(''));
const stage = await mkdtemp(join(output, 'stage-'));
try {
  async function pack(directory, entries) {
    for (const [path, data] of entries) {
      const file = join(stage, directory, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, data);
    }
    const tar = execFileSync('tar', ['--format=ustar', '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner',
      '--mode=u=rwX,go=rX', '-cf', '-', directory], { cwd: stage, env: { PATH: process.env.PATH, LC_ALL: 'C' }, maxBuffer: 8 << 20 });
    return gzipSync(tar, { level: 9 });
  }
  const bytes = await pack(name, files);
  const checksum = `${digest(bytes)}  ${archive}\n`;
  await writeFile(join(output, archive), bytes);
  await writeFile(join(output, `${archive}.sha256`), checksum);
  const included = ['dist/index.js', 'LICENSE', 'LICENSE.pi-dcp', 'NOTICE', 'README.md'];
  const published = new Map(included.map(path => [path, files.get(path)]));
  published.set(`source/${archive}`, bytes);
  published.set(`source/${archive}.sha256`, checksum);
  const fields = ['name', 'version', 'displayName', 'description', 'type', 'license', 'repository', 'engines', 'pi', 'peerDependencies'];
  const pkg = Object.fromEntries(fields.map(key => [key, manifest[key]]));
  pkg.files = [...published.keys()];
  pkg.publishConfig = { access: 'public' };
  published.set('package.json', `${JSON.stringify(pkg, null, 2)}\n`);
  const npm = await pack('package', published);
  await writeFile(join(output, `${name}.tgz`), npm);
  process.stdout.write(`${checksum}${digest(npm)}  ${name}.tgz\n`);
} finally {
  await rm(stage, { recursive: true, force: true });
}
