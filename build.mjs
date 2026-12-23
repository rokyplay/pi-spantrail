import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adapt } from './upstream.mjs';

const here = import.meta.dirname;
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const upstreamDigest = 'dbd45ec7eaf080e923243c877b64e5dcb68ff92c41c65fa0ce744f994eccbf53';

export async function build({ modules = join(here, 'node_modules'), normalize, legacyDigests = [], inspect, archived = false } = {}) {
  const manifest = await json(join(here, 'package.json'));
  const upstream = await realpath(archived ? join(here, 'source/pi-dcp') : join(modules, '@pi-vault/pi-dcp'));
  const src = join(upstream, 'src');
  const esbuild = createRequire(import.meta.url)(join(modules, 'esbuild'));
  const vault = await json(join(upstream, 'package.json'));
  if (vault.name !== '@pi-vault/pi-dcp' || vault.version !== manifest.devDependencies[vault.name] ||
      esbuild.version !== manifest.devDependencies.esbuild ||
      !(await readFile(join(upstream, 'LICENSE'))).equals(await readFile(join(here, 'LICENSE.pi-dcp')))) {
    throw new Error('Review Pi DCP, its license, and esbuild against the pinned versions before building');
  }
  const sources = new Map();
  const result = await esbuild.build({
    absWorkingDir: here, entryPoints: ['extension.mjs'], write: false, platform: 'node', format: 'esm',
    bundle: true, metafile: !!inspect, minifyWhitespace: true, target: 'node24', legalComments: 'none',
    external: Object.keys(manifest.peerDependencies), alias: { [vault.name]: upstream },
    plugins: [{ name: manifest.name, setup(builder) {
      builder.onResolve({ filter: /^spans:projection$/ }, () => ({ path: join(here, 'projection.mjs') }));
      builder.onLoad({ filter: /\.ts$/ }, async ({ path }) => {
        const name = relative(src, path).replaceAll('\\', '/');
        if (name.startsWith('../') || name.startsWith('prompts/') || name.startsWith('subagents/')) throw new Error(`Unexpected dependency: ${name}`);
        const raw = await readFile(path, 'utf8');
        sources.set(name, raw);
        return { loader: 'ts', contents: adapt(name, normalize ? normalize(name, raw) : raw) };
      });
    } }],
  });
  const hash = createHash('sha256');
  for (const name of ['utils/tokens.ts', 'tui/notification.ts']) {
    if (sources.has(name)) throw new Error(`Unexpected legacy metrics module: ${name}`);
    sources.set(name, await readFile(join(src, name), 'utf8'));
  }
  for (const name of [...sources.keys()].sort()) hash.update(name).update('\0').update(sources.get(name)).update('\0');
  const digest = hash.digest('hex');
  if (digest !== upstreamDigest && !legacyDigests.includes(digest)) throw new Error(`Unrecognized Pi DCP source digest: ${digest}`);
  if (inspect) await inspect(result.metafile, sources);
  return result.outputFiles[0].contents;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const bundle = await build({ archived: process.argv[2] === '--archived' });
  await mkdir(join(here, 'dist'), { recursive: true });
  await writeFile(join(here, 'dist/index.js'), bundle);
}
