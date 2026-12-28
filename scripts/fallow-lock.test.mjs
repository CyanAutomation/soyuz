import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
const platforms = [
  'darwin-arm64', 'darwin-x64', 'linux-arm64-gnu', 'linux-arm64-musl',
  'linux-x64-gnu', 'linux-x64-musl', 'win32-arm64-msvc', 'win32-x64-msvc',
];

test('Fallow 4.0.1 and the health-baseline v3 fallback are exactly locked', () => {
  assert.equal(packageJson.devDependencies.fallow, '4.0.1');
  assert.equal(packageJson.devDependencies['fallow-legacy'], 'npm:fallow@3.59.1');
  assert.match(packageJson.scripts.health, /node_modules\/fallow-legacy\/bin\/fallow health --baseline fallow-baselines\/health-baseline\.json/);
  assert.equal(packageJson.scripts['health:changed'], 'fallow audit');
  for (const [name, version] of [['node_modules/fallow', '4.0.1'], ['node_modules/fallow-legacy', '3.59.1']]) {
    const entry = lock.packages[name];
    assert.equal(entry?.version, version, `${name} version`);
    assert.match(entry?.resolved ?? '', /https:\/\/registry\.npmjs\.org\/fallow\/-\/fallow-/);
    assert.match(entry?.integrity ?? '', /^sha512-[A-Za-z0-9+/]+=*$/);
  }
});

test('all Fallow native platform packages have exact versions and integrity hashes', () => {
  const packages = lock.packages;
  for (const platform of platforms) {
    for (const version of ['3.59.1', '4.0.1']) {
      const entry = Object.entries(packages).find(([path, value]) =>
        path.endsWith(`/@fallow-cli/${platform}`) && value.version === version)?.[1];
      assert.ok(entry, `missing @fallow-cli/${platform}@${version}`);
      assert.match(entry.resolved ?? '', new RegExp(`https://registry\\.npmjs\\.org/@fallow-cli/${platform}/-/${platform}-${version}\\.tgz`));
      assert.match(entry.integrity ?? '', /^sha512-[A-Za-z0-9+/]+=*$/);
      assert.equal(entry.optional, true, `@fallow-cli/${platform}@${version} remains an optional platform package`);
    }
  }
});
