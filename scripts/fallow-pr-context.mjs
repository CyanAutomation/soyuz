import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const sha = /^[0-9a-f]{40}$/;

function requiredText(value, label) {
  if (typeof value !== 'string' || value.length === 0 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error('Missing or invalid PR ' + label + '.');
  }
  return value;
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function resolvePullRequestContext({
  headSha, baseSha, sourceRepository, sourceRef, targetRepository, targetRef, cwd = process.cwd(),
}) {
  if (!sha.test(headSha ?? '') || !sha.test(baseSha ?? '')) {
    throw new Error('PR head and base must be full commit SHAs.');
  }
  requiredText(sourceRepository, 'source repository');
  requiredText(sourceRef, 'source ref');
  requiredText(targetRepository, 'target repository');
  requiredText(targetRef, 'target ref');

  const analyzedHead = git(['rev-parse', '--verify', 'HEAD^{commit}'], cwd);
  if (analyzedHead !== headSha) throw new Error('Checked-out HEAD does not match the PR source commit.');
  const resolvedBase = git(['rev-parse', '--verify', baseSha + '^{commit}'], cwd);
  if (resolvedBase !== baseSha) throw new Error('PR target commit did not resolve exactly.');

  const mergeBases = git(['merge-base', '--all', analyzedHead, resolvedBase], cwd)
    .split(/\s+/u).filter(Boolean);
  if (mergeBases.length !== 1 || !sha.test(mergeBases[0] ?? '')) {
    throw new Error('PR source and target must have one unique merge base.');
  }
  const mergeBase = git(['rev-parse', '--verify', mergeBases[0] + '^{commit}'], cwd);

  return {
    source: { repository: sourceRepository, ref: sourceRef, sha: headSha },
    target: { repository: targetRepository, ref: targetRef, sha: baseSha },
    merge_base_sha: mergeBase,
    analyzed_head_sha: analyzedHead,
  };
}

function main() {
  const [headSha, baseSha, sourceRepository, sourceRef, targetRepository, targetRef, outputPath] = process.argv.slice(2);
  try {
    if (!outputPath) throw new Error('Missing PR context output path.');
    const context = resolvePullRequestContext({ headSha, baseSha, sourceRepository, sourceRef, targetRepository, targetRef });
    writeFileSync(outputPath, JSON.stringify(context, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  } catch (error) {
    console.error('Fallow PR context is unverified: ' + (error instanceof Error ? error.message : 'unknown error'));
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
