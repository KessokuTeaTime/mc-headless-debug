import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { publish: { type: 'boolean' }, verify: { type: 'boolean' } } });
assert(!(values.publish && values.verify), 'Choose --publish or --verify');
const { name, version } = JSON.parse(await readFile('package.json', 'utf8'));
const tag = `v${version}`;
const filename = `${name}-${version}.tgz`;
const registry = 'https://registry.npmjs.org/';
const repository = 'KessokuTeaTime/mc-headless-debug';
const live = values.publish || values.verify;
const ci = process.env.GITHUB_ACTIONS === 'true';
if (live && ci) assert.equal(process.env.GITHUB_REF, `refs/tags/${tag}`);

async function installer() {
  let bytes, expected;
  if (live) {
    // Never rebuild for npm: publish exactly what users downloaded from this tag.
    const release = JSON.parse(execFileSync('gh', ['api', `repos/${repository}/releases/tags/${tag}`], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 30_000,
    }));
    assert.equal(release.tag_name, tag);
    assert(!release.draft && !release.prerelease, 'A public stable GitHub Release is required');
    const asset = release.assets.find(item => item.name === filename);
    assert(asset?.digest?.startsWith('sha256:'), `Missing release asset or digest: ${filename}`);
    expected = asset.digest.slice(7);
    const response = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status} downloading ${filename}`);
    bytes = Buffer.from(await response.arrayBuffer());
  } else {
    const file = join('artifacts', 'release', tag, filename);
    bytes = await readFile(file);
    expected = (await readFile(`${file}.sha256`, 'utf8')).trim().split(/\s+/)[0];
  }
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expected, 'Installer checksum mismatch');
  return bytes;
}

async function registryIntegrity() {
  const response = await fetch(`${registry}${name}/${version}`, { signal: AbortSignal.timeout(15_000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status}`);
  const manifest = await response.json();
  assert.equal(manifest.version, version);
  return manifest.dist.integrity;
}

const bytes = await installer();
const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
const dir = await mkdtemp(join(tmpdir(), 'mchd-publish-'));
try {
  const archive = join(dir, filename);
  await writeFile(archive, bytes);
  const manifest = JSON.parse(execFileSync('tar', ['-xOzf', archive, 'package/package.json']));
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, version);
  assert(!manifest.private && manifest.bin.mchd && manifest.bin['mchd-mcp'], 'Expected the public unified installer');
  const published = live ? await registryIntegrity() : null;
  const flags = ['--ignore-scripts', `--registry=${registry}`];
  if (published === null && !values.verify) {
    const options = !live ? ['--dry-run'] : ci ? ['--provenance'] : [];
    execFileSync('npm', ['publish', archive, '--access', 'public', ...flags, ...options], { stdio: 'inherit', cwd: dir });
  }
  if (live) {
    const actual = values.verify || published !== null ? published : await registryIntegrity();
    assert(actual, `${name}@${version} is not visible on npm. Run --verify again after publication.`);
    assert.equal(actual, integrity, `Registry bytes do not match ${tag}. If the version is still propagating, retry --verify.`);
    execFileSync('npm', ['install', `${name}@${version}`, '--prefix', dir, '--cache', join(dir, 'cache'),
      '--no-audit', '--no-fund', '--no-save', ...flags], { cwd: dir, stdio: 'inherit' });
    const cli = join(dir, 'node_modules', name, 'bin', 'mchd.js');
    const inventory = JSON.parse(execFileSync(process.execPath, [cli, 'adapter', 'list', '--bundled', '--json'], { cwd: dir }));
    assert.equal(inventory.version, version);
    assert.equal(inventory.adapters.length, 10);
    console.log(`Verified npm install of ${name}@${version} against GitHub Release ${tag}`);
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
