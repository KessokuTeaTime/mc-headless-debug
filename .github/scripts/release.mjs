import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [action, arg] = process.argv.slice(2);
const read = file => readFileSync(file, 'utf8');
const { version, name } = JSON.parse(read('package.json'));
const tag = `v${version}`;
const files = ['package.json', ...globSync('packages/*/package.json'), 'skills/minecraft-headless-debug/scripts/bootstrap.mjs', 'skills/minecraft-headless-debug/SKILL.md', 'README.md'];
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
assert.match(version, stable);
for (const file of files) {
  if (file.endsWith('.json')) assert.equal(JSON.parse(read(file)).version, version, file);
  else assert.ok(read(file).includes(file.endsWith('.mjs') ? `const pinned = '${version}';` : `${name}-${version}.tgz`), file);
}
if (action === 'bump') {
  assert.match(arg, stable);
  for (const file of files) {
    const text = read(file);
    const updated = file.endsWith('.json') ? text.replace(`"version": "${version}"`, `"version": "${arg}"`)
      : file.endsWith('.mjs') ? text.replace(`const pinned = '${version}'`, `const pinned = '${arg}'`)
      : text.replaceAll(`${name}-${version}.tgz`, `${name}-${arg}.tgz`).replaceAll(`minecraft-headless-debug-${version}.tar.gz`, `minecraft-headless-debug-${arg}.tar.gz`);
    if (text !== updated) writeFileSync(file, updated);
  }
} else if (action === 'stage') {
  if (arg) assert.equal(arg, tag, 'Release tag does not match package version');
  const dir = 'artifacts/distribution';
  const out = `artifacts/release/${tag}`;
  const skill = 'minecraft-headless-debug';
  const npm = `${name}-${version}.tgz`;
  const portable = `${skill}-${version}.tar.gz`;
  const online = `${skill}-online-${version}.tar.gz`;
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const archive = readFileSync(`${dir}/${npm}`);
  const checksum = `${digest(archive)}  ${npm}\n`;
  assert.equal(read(`${dir}/${npm}.sha256`), checksum);
  const extract = (file, member) => execFileSync('tar', ['-xOzf', `${dir}/${file}`, member], { maxBuffer: 64 * 1024 * 1024 });
  const manifest = JSON.parse(extract(npm, 'package/package.json'));
  assert.equal(manifest.version, version);
  assert.equal(manifest.name, name);
  assert.equal(digest(extract(portable, `${skill}/assets/${npm}`)), digest(archive));
  for (const member of ['scripts/bootstrap.mjs', 'SKILL.md']) {
    assert.equal(extract(portable, `${skill}/${member}`).toString(), read(`skills/${skill}/${member}`), `Stale ${member}; rebuild the distribution`);
  }
  mkdirSync(out, { recursive: true });
  const sidecar = `${skill}/assets/${npm}.sha256`;
  assert.equal(extract(portable, sidecar).toString(), checksum, 'Portable Skill checksum mismatch');
  // Extract just the online files from the already verified portable archive.
  const members = [`${skill}/SKILL.md`, `${skill}/scripts/bootstrap.mjs`, sidecar];
  const scratch = mkdtempSync(join(tmpdir(), 'mchd-online-'));
  try {
    execFileSync('tar', ['-xzf', `${dir}/${portable}`, '-C', scratch, ...members]);
    execFileSync('tar', ['-czf', `${out}/${online}`, '-C', scratch, ...members]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  writeFileSync(`${out}/${npm}`, archive);
  writeFileSync(`${out}/${npm}.sha256`, checksum);
  writeFileSync(`${out}/${portable}`, readFileSync(`${dir}/${portable}`));
  const assets = [npm, `${npm}.sha256`, portable, online];
  writeFileSync(`${out}/SHA256SUMS`, assets.map(file => `${digest(readFileSync(`${out}/${file}`))}  ${file}\n`).join(''));
  console.log(`Staged ${tag} in ${out}`);
} else assert.equal(action, 'check');
