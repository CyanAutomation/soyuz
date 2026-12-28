import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolvePullRequestContext } from './fallow-pr-context.mjs';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-pr-context-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('config', 'user.email', 'context@example.test');
  git('config', 'user.name', 'Fallow context fixture');
  writeFileSync(join(dir, 'tracked.txt'), 'root\n');
  git('add', 'tracked.txt');
  git('commit', '-m', 'root');
  const root = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, 'tracked.txt'), 'base\n');
  git('commit', '-am', 'base');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(dir, 'tracked.txt'), 'head\n');
  git('commit', '-am', 'head');
  const head = git('rev-parse', 'HEAD');
  return { dir, git, root, base, head };
}

const identity = {
  sourceRepository: 'CyanAutomation/soyuz-fork', sourceRef: 'feature/fallow-4',
  targetRepository: 'CyanAutomation/soyuz', targetRef: 'main',
};

test('resolves exact PR source, target, analyzed head and one full merge base', () => {
  const f = fixture();
  try {
    const result = resolvePullRequestContext({ headSha: f.head, baseSha: f.base, cwd: f.dir, ...identity });
    assert.deepEqual(result, {
      source: { repository: identity.sourceRepository, ref: identity.sourceRef, sha: f.head },
      target: { repository: identity.targetRepository, ref: identity.targetRef, sha: f.base },
      merge_base_sha: f.base,
      analyzed_head_sha: f.head,
    });
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('rejects invalid, missing, or mismatched PR source and base commits', () => {
  const f = fixture();
  try {
    for (const context of [
      { headSha: f.root, baseSha: f.base, ...identity },
      { headSha: f.head, baseSha: 'not-a-sha', ...identity },
      { headSha: f.head, baseSha: 'd'.repeat(40), ...identity },
      { headSha: f.head, baseSha: f.base, ...identity, sourceRepository: '' },
      { headSha: f.head, baseSha: f.base, ...identity, sourceRef: '' },
      { headSha: f.head, baseSha: f.base, ...identity, targetRepository: '' },
      { headSha: f.head, baseSha: f.base, ...identity, targetRef: '' },
    ]) {
      assert.throws(() => resolvePullRequestContext({ cwd: f.dir, ...context }));
    }
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('rejects a PR history with multiple best merge bases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-pr-crisscross-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git('init', '-q');
    git('config', 'user.email', 'context@example.test');
    git('config', 'user.name', 'Fallow context fixture');
    writeFileSync(join(dir, 'root.txt'), 'root\n');
    git('add', 'root.txt');
    git('commit', '-m', 'root');
    const root = git('rev-parse', 'HEAD');
    git('checkout', '-q', '-b', 'left');
    writeFileSync(join(dir, 'left.txt'), 'left\n');
    git('add', 'left.txt');
    git('commit', '-m', 'left');
    const left = git('rev-parse', 'HEAD');
    git('checkout', '-q', root);
    git('checkout', '-q', '-b', 'right');
    writeFileSync(join(dir, 'right.txt'), 'right\n');
    git('add', 'right.txt');
    git('commit', '-m', 'right');
    const right = git('rev-parse', 'HEAD');
    git('checkout', '-q', left);
    git('merge', '--no-ff', '-m', 'left merges right', right);
    const leftMerge = git('rev-parse', 'HEAD');
    git('checkout', '-q', right);
    git('merge', '--no-ff', '-m', 'right merges left', left);
    const rightMerge = git('rev-parse', 'HEAD');
    assert.throws(() => resolvePullRequestContext({
      headSha: rightMerge, baseSha: leftMerge, cwd: dir, ...identity,
    }), /unique merge base/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI writes one context artifact and refuses to overwrite it', () => {
  const f = fixture();
  const output = join(f.dir, 'context.json');
  const script = fileURLToPath(new URL('./fallow-pr-context.mjs', import.meta.url));
  try {
    const args = [script, f.head, f.base, identity.sourceRepository, identity.sourceRef,
      identity.targetRepository, identity.targetRef, output];
    const run = spawnSync(process.execPath, args, { cwd: f.dir, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(readFileSync(output, 'utf8')).analyzed_head_sha, f.head);
    assert.equal(spawnSync(process.execPath, args, { cwd: f.dir, encoding: 'utf8' }).status, 2);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});
