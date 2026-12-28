import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { artifactReport, classifyAudit, summarize } from './fallow-ci-report.mjs';

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const sample = verdict => ({
  kind: 'audit', command: 'audit', protocol_version: 1, schema_version: 1,
  version: '4.0.1', verdict, exit_code: verdict === 'fail' ? 1 : 0,
  changed_files_count: 2, base_ref: base, head_sha: head.slice(0, 7),
  summary: {
    dead_code_findings: 0, dead_code_has_errors: false, complexity_findings: 0,
    max_cyclomatic: null, duplication_clone_groups: 0,
    invalid_suppression_marker_findings: 0,
    invalid_threshold_override_findings: 0, by_rule: {}, total_findings: 0,
  },
  workspace_diagnostics: [], findings: [],
  dead_code: { schema_version: 1, version: '4.0.1', total_findings: 0, summary: { total_findings: 0 }, findings: [] },
  duplication: { schema_version: 1, version: '4.0.1', summary: { total_findings: 0 }, findings: [] },
  health: { schema_version: 1, summary: { total_findings: 0 }, sections: ['complexity'], findings: [] },
  architecture: { schema_version: 1, total_findings: 0, findings: [] },
  type_aware: { enabled: false, version: null },
  attribution: {
    gate: 'new-only', worsened: 'warn',
    dead_code_introduced: 0, dead_code_inherited: 12,
    complexity_introduced: 0, complexity_inherited: 3,
    duplication_introduced: 0, duplication_inherited: 5,
    complexity_worsened: 1, diff_risk_introduced: 0,
    invalid_suppression_marker_introduced: 0, invalid_suppression_marker_inherited: 0,
    invalid_threshold_override_introduced: 0, invalid_threshold_override_inherited: 0,
    styling_introduced: 0, styling_inherited: 0, duplication_demoted: 0,
  },
  gate_outcomes: { 'audit-verdict': { status: verdict, enforced: true } },
});

test('clean, warnings and introduced findings are distinct advisory outcomes', () => {
  for (const [verdict, status, label] of [['pass', 0, 'Clean'], ['warn', 0, 'Warnings'], ['fail', 1, 'Introduced findings']]) {
    const result = classifyAudit(sample(verdict), status, base, head);
    assert.equal(result.label, label);
    assert.equal(result.exit, 0);
    assert.match(summarize(result), /Dead code \| 0 \| 12/);
  }
});

test('runner errors, malformed/missing reports and mismatched verdicts fail visibly', () => {
  for (const [report, status, actualBase, actualHead] of [
    [sample('pass'), 2, base, head],
    [sample('pass'), 127, base, head],
    [undefined, 0, base, head],
    [{ verdict: 'pass' }, 0, base, head],
    [{ ...sample('pass'), schema_version: 2 }, 0, base, head],
    [{ ...sample('pass'), version: '4.0.0' }, 0, base, head],
    [{ ...sample('pass'), protocol_version: undefined }, 0, base, head],
    [{ ...sample('pass'), exit_code: 1 }, 0, base, head],
    [{ ...sample('pass'), workspace_diagnostics: undefined }, 0, base, head],
    [{ ...sample('pass'), health: undefined }, 0, base, head],
    [{ ...sample('pass'), duplication: { ...sample('pass').duplication, findings: undefined } }, 0, base, head],
    [{ ...sample('pass'), summary: { ...sample('pass').summary, total_findings: undefined } }, 0, base, head],
    [{ ...sample('pass'), changed_files_count: undefined }, 0, base, head],
    ...['dead_code_introduced', 'dead_code_inherited', 'complexity_introduced', 'complexity_inherited',
      'duplication_introduced', 'duplication_inherited', 'complexity_worsened', 'diff_risk_introduced',
      'invalid_suppression_marker_introduced', 'invalid_suppression_marker_inherited',
      'invalid_threshold_override_introduced', 'invalid_threshold_override_inherited',
      'styling_introduced', 'styling_inherited', 'duplication_demoted'].map(key => {
      const attribution = { ...sample('pass').attribution };
      delete attribution[key];
      return [{ ...sample('pass'), attribution }, 0, base, head];
    }),
    [sample('pass'), 1, base, head],
    [sample('fail'), 0, base, head],
    [sample('pass'), 0, 'c'.repeat(40), head],
    [sample('pass'), 0, base, 'c'.repeat(40)],
    [{ ...sample('pass'), attribution: { gate: 'all' } }, 0, base, head],
    [{ ...sample('pass'), attribution: { gate: 'new-only' } }, 0, base, head],
    [{ ...sample('pass'), attribution: undefined }, 0, base, head],
    [{ ...sample('pass'), attribution: null }, 0, base, head],
    [{ ...sample('pass'), attribution: [] }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: [] }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: null }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, extra: null } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, extra: {} } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, extra: { status: 'mystery', enforced: true } } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, extra: { status: 'pass', enforced: 'false' } } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, parse: { status: 'fail', enforced: true } } }, 0, base, head],
    [{ ...sample('pass'), gate_outcomes: { 'audit-verdict': { status: 'pass', enforced: true }, parse: { status: 'skipped', enforced: true } } }, 0, base, head],
  ]) {
    const result = classifyAudit(report, status, actualBase, actualHead);
    assert.equal(result.exit, 2);
    assert.equal(result.label, 'Audit execution error');
  }
});

test('v4 styling counts distinguish a measured zero from inherited findings', () => {
  const report = sample('pass');
  assert.match(summarize(classifyAudit(report, 0, base, head)), /Styling \| 0 \| 0/);
  report.attribution.styling_inherited = 7;
  assert.match(summarize(classifyAudit(report, 0, base, head)), /Styling \| 0 \| 7/);
});

test('known optional gate statuses permit explicitly unenforced or skipped outcomes', () => {
  const report = sample('pass');
  report.gate_outcomes.extra = { status: 'fail', enforced: false };
  report.gate_outcomes.skipped = { status: 'skipped', enforced: false };
  assert.equal(classifyAudit(report, 0, base, head).label, 'Clean');
});

test('degrading analysis diagnostics fail closed without blocking informational diagnostics', () => {
  const report = sample('pass');
  report.workspace_diagnostics = [{ kind: 'boundaries-not-configured', severity: 'error' }];
  assert.equal(classifyAudit(report, 0, base, head).exit, 0);
  report.workspace_diagnostics.push({ kind: 'source-parse-degraded', severity: 'info', degrades_analysis: true });
  assert.equal(classifyAudit(report, 0, base, head).exit, 2);
});

test('zero-delta v4 reports require a clean verdict and zero introduced counts', () => {
  const report = sample('pass');
  report.changed_files_count = 0;
  report.summary.total_findings = 0;
  report.attribution.complexity_worsened = 0;
  delete report.dead_code;
  delete report.duplication;
  delete report.health;
  delete report.architecture;
  delete report.workspace_diagnostics;
  delete report.findings;
  assert.equal(classifyAudit(report, 0, base, head).exit, 0);
  report.attribution.styling_introduced = 1;
  assert.equal(classifyAudit(report, 0, base, head).exit, 2);
  report.attribution.styling_introduced = 0;
  report.summary.total_findings = 1;
  assert.equal(classifyAudit(report, 0, base, head).exit, 2);
});

test('CLI keeps verdict on summary write failure and isolates raw JSON from workflow commands', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-ci-report-'));
  const script = fileURLToPath(new URL('./fallow-ci-report.mjs', import.meta.url));
  try {
    // Real checkout, so the abbreviated SHA must uniquely resolve.
    const currentHead = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const path = join(dir, 'audit.json');
    const report = { ...sample('pass'), base_ref: currentHead, head_sha: currentHead.slice(0, 7),
      details: '##[error]untrusted diagnostic\n::error::untrusted diagnostic' };
    writeFileSync(path, JSON.stringify(report));
    // A directory cannot be appended to as a file, reliably including as root.
    const run = spawnSync(process.execPath, [script, path, '0', currentHead, currentHead], {
      encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: dir },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /## Fallow: Clean/);
    assert.match(run.stdout, /::warning::Could not write Fallow job summary/);
    const stop = run.stdout.match(/::stop-commands::([0-9a-f-]+)\n/);
    assert.ok(stop);
    const jsonStart = stop.index + stop[0].length;
    const resume = run.stdout.indexOf('\n::' + stop[1] + '::', jsonStart);
    assert.ok(resume > jsonStart);
    assert.match(run.stdout.slice(jsonStart, resume), /untrusted diagnostic/);

    const error = spawnSync(process.execPath, [script, path, '2', currentHead, currentHead], {
      encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: dir },
    });
    assert.equal(error.status, 2, error.stderr);
    assert.match(error.stdout, /## Fallow: Audit execution error/);
    assert.match(error.stdout, /::error::Fallow exited with status 2/);

    // A matching prefix for a fictitious commit must not be considered valid.
    report.base_ref = base;
    report.head_sha = head.slice(0, 7);
    writeFileSync(path, JSON.stringify(report));
    const unresolved = spawnSync(process.execPath, [script, path, '0', base, head], { encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: dir } });
    assert.equal(unresolved.status, 2);
    assert.match(unresolved.stdout, /does not uniquely resolve/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('CLI logs captured tool diagnostics with workflow commands disabled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-ci-diag-'));
  const script = fileURLToPath(new URL('./fallow-ci-report.mjs', import.meta.url));
  const currentHead = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const input = join(dir, 'audit.json');
  const output = join(dir, 'artifact.json');
  const diagnostics = join(dir, 'stderr.txt');
  const contextFile = join(dir, 'context.json');
  const env = { ...process.env, GITHUB_STEP_SUMMARY: join(dir, 'test-summary.md') };
  try {
    writeFileSync(input, JSON.stringify({ ...sample('pass'), base_ref: currentHead, head_sha: currentHead.slice(0, 7) }));
    writeFileSync(diagnostics, 'some message\n::error::untrusted diagnostic\n');
    const context = {
      source: { repository: 'CyanAutomation/soyuz', ref: 'codex/fallow-4-rollout', sha: currentHead },
      target: { repository: 'CyanAutomation/soyuz', ref: 'main', sha: currentHead },
      merge_base_sha: currentHead, analyzed_head_sha: currentHead,
    };
    writeFileSync(contextFile, JSON.stringify(context));
    const run = spawnSync(process.execPath, [script, input, '0', currentHead, currentHead, output, diagnostics, contextFile], { encoding: 'utf8', env });
    assert.equal(run.status, 0);
    assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')).pull_request, context);
    const stop = run.stdout.match(/::stop-commands::([0-9a-f-]+)\n/);
    assert.ok(stop);
    const diagStart = stop.index + stop[0].length;
    const resume = run.stdout.indexOf('\n::' + stop[1] + '::', diagStart);
    assert.ok(resume > diagStart);
    assert.match(run.stdout.slice(diagStart, resume), /::error::untrusted diagnostic/);
    assert.doesNotMatch(run.stdout.slice(0, stop.index), /::error::untrusted diagnostic/);
    assert.doesNotMatch(run.stdout.slice(resume), /::error::untrusted diagnostic/);
    const missing = spawnSync(process.execPath, [script, input, '0', currentHead, currentHead, join(dir, 'missing-output.json'), join(dir, 'missing-stderr')], { encoding: 'utf8', env });
    assert.equal(missing.status, 2);
    assert.equal(existsSync(join(dir, 'missing-output.json')), false);
    writeFileSync(contextFile, JSON.stringify({ ...context, analyzed_head_sha: base }));
    const mismatchPath = join(dir, 'mismatched-context-output.json');
    const mismatch = spawnSync(process.execPath,
      [script, input, '0', currentHead, currentHead, mismatchPath, diagnostics, contextFile], { encoding: 'utf8', env });
    assert.equal(mismatch.status, 2);
    assert.match(mismatch.stdout, /does not match the audit context/);
    assert.equal(existsSync(mismatchPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('raw artifact retains the exact report and true attribution while examples remain bounded', () => {
  const report = sample('warn');
  report.version = '4.0.1';
  report.health.findings = [
    { details: { introduced: false, attribution: 'inherited', path: 'src/inherited.js', name: 'inherited' }, location: { path: 'src/inherited.js', line: 2 } },
    { details: { introduced: false, attribution: 'worsened', path: 'src/a.js', name: 'f\n::error::bad`', raw: 'SECRET_FRAGMENT' }, location: { path: 'src/a.js', line: 4 } },
    ...Array.from({ length: 210 }, (_, i) => ({ details: { introduced: true, path: 'src/b.js', name: 'newFn' + i }, location: { path: 'src/b.js', line: i + 1 } })),
  ];
  report.duplication.findings = [{ details: { introduced: true,
    instances: [{ file: 'src/c.js', start_line: 3, fragment: 'SECRET_FRAGMENT' }] } }];
  report.dead_code.findings = [{ rule: 'unused-file', details: { introduced: true },
    location: { path: 'src/unused.js' }, actions: ['SECRET_FRAGMENT'] }];
  const result = classifyAudit(report, 0, base, head);
  assert.equal(result.label, 'Warnings', result.reason);
  const artifact = artifactReport(result, base, head);
  assert.equal(artifact.analyzed_head_sha, head);
  assert.equal(artifact.validated_base_sha, base);
  assert.equal(artifact.fallow_version, '4.0.1');
  assert.equal(artifact.verdict, 'warn');
  assert.deepEqual(artifact.raw_report, report);
  assert.equal(artifact.attribution.complexity_worsened, 1);
  assert.match(JSON.stringify(artifact), /SECRET_FRAGMENT/);
  const summary = summarize(result);
  assert.equal(summary.match(/^- (?:Worsened|Introduced) complexity:/gm).length, 10);
  assert.doesNotMatch(summary, /SECRET_FRAGMENT|::error::|src\/inherited/);
});

function createFallowFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'fallow-ci-real-'));
  const evidenceDir = mkdtempSync(join(tmpdir(), 'fallow-ci-evidence-'));
  const script = fileURLToPath(new URL('./fallow-ci-report.mjs', import.meta.url));
  const fallow = fileURLToPath(new URL('../node_modules/fallow/bin/fallow', import.meta.url));
  const expectedVersion = JSON.parse(readFileSync(new URL('../node_modules/fallow/package.json', import.meta.url), 'utf8')).version;
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const path = name => join(dir, name);
  const evidencePath = name => join(evidenceDir, name);
  const env = { ...process.env, GITHUB_STEP_SUMMARY: evidencePath('summary.md') };
  const existing = [
    'function choose(x) {',
    ...Array.from({ length: 4 }, (_, i) => '  if (x === ' + i + ') return ' + i + ';'),
    '  return -1;',
    '}',
    'console.log(choose(Number(process.argv[2])));',
    '',
  ].join('\n');
  git('init', '-q');
  git('config', 'user.email', 'test@example.test');
  git('config', 'user.name', 'Fallow fixture');
  mkdirSync(path('src'));
  mkdirSync(path('node_modules')); // no fixture dependencies
  writeFileSync(path('package.json'), JSON.stringify({ name: 'audit-fixture', private: true, type: 'module', main: 'src/index.js' }));
  writeFileSync(path('.fallowrc.json'), JSON.stringify({ entry: ['src/index.js'], health: { maxCognitive: 3, maxCyclomatic: 3 } }));
  git('add', 'package.json', '.fallowrc.json');
  writeFileSync(path('src/index.js'), existing);
  git('add', 'src');
  git('commit', '-m', 'base');

  return {
    dir, evidenceDir, git, path, evidencePath, env, existing,
    baseRef: git('rev-parse', 'HEAD'), script, fallow, expectedVersion,
  };
}

function commitAuditHead(fixture, spec) {
  fixture.git('checkout', '--detach', fixture.baseRef);
  for (const [name, source] of Object.entries(spec.additionalFiles ?? {})) writeFileSync(fixture.path(name), source);
  writeFileSync(fixture.path('src/index.js'), spec.source);
  fixture.git('add', 'src');
  fixture.git('commit', '-m', spec.label);
  return fixture.git('rev-parse', 'HEAD');
}

function runFallow(fixture, baseRef) {
  return spawnSync(process.execPath,
    [fixture.fallow, 'audit', '--base', baseRef, '--gate', 'new-only', '--format', 'json'],
    { cwd: fixture.dir, encoding: 'utf8', env: fixture.env });
}

function runReporter(fixture, input, status, baseRef, headRef, artifact) {
  return spawnSync(process.execPath,
    [fixture.script, input, String(status), baseRef, headRef, artifact],
    { cwd: fixture.dir, encoding: 'utf8', env: fixture.env });
}

function verifyZeroDelta(fixture, label, headRef) {
  const run = runFallow(fixture, headRef);
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.version, '4.0.1');
  assert.equal(report.schema_version, 1);
  assert.equal(report.protocol_version, 1);
  assert.equal(report.changed_files_count, 0);
  assert.equal(report.summary.total_findings, 0);
  const input = fixture.evidencePath(label + '-zero.json');
  const output = fixture.evidencePath(label + '-zero-artifact.json');
  writeFileSync(input, run.stdout);
  assert.equal(runReporter(fixture, input, run.status, headRef, headRef, output).status, 0);
  const evidence = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(evidence.raw_report.changed_files_count, 0);
  assert.equal(evidence.raw_report.exit_code, 0);
}

function verifyChangedAudit(fixture, spec, headRef) {
  const run = runFallow(fixture, fixture.baseRef);
  assert.equal(run.status, spec.status, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.version, fixture.expectedVersion);
  assert.equal(report.protocol_version, 1);
  assert.equal(report.schema_version, 1);
  assert.equal(report.verdict, spec.expected);
  const input = fixture.evidencePath(spec.label + '.json');
  const output = fixture.evidencePath(spec.label + '-artifact.json');
  writeFileSync(input, run.stdout);
  const classified = runReporter(fixture, input, run.status, fixture.baseRef, headRef, output);
  assert.equal(classified.status, 0, classified.stdout + classified.stderr);
  for (const example of spec.examples ?? []) assert.ok(classified.stdout.includes(example), classified.stdout);
  const evidence = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(evidence.verdict, spec.expected);
  assert.equal(evidence.validated_base_sha, fixture.baseRef);
  assert.equal(evidence.analyzed_head_sha, headRef);
  assert.deepEqual(evidence.raw_report, report);
  for (const key of spec.positiveCounts ?? []) assert.ok(evidence.attribution[key] > 0, key);
  assert.equal(runReporter(fixture, input, run.status, fixture.baseRef, headRef, output).status, 2);
}

function verifyMalformedAudit(fixture) {
  const invalid = runFallow(fixture, 'not-a-valid-ref');
  assert.equal(invalid.status, 2);
  const malformed = fixture.evidencePath('malformed.json');
  const artifact = fixture.evidencePath('invalid-artifact.json');
  writeFileSync(malformed, '{broken');
  const headRef = fixture.git('rev-parse', 'HEAD');
  assert.equal(runReporter(fixture, malformed, 0, fixture.baseRef, headRef, artifact).status, 2);
  assert.equal(runReporter(fixture, malformed, invalid.status, fixture.baseRef, headRef, artifact).status, 2);
  assert.equal(existsSync(artifact), false);
}

function verifyDegradedAudit(fixture) {
  fixture.git('checkout', '--detach', fixture.baseRef);
  writeFileSync(fixture.path('src/index.js'), 'export const live = ;\n');
  fixture.git('add', 'src/index.js');
  fixture.git('commit', '-m', 'degraded source');
  const headRef = fixture.git('rev-parse', 'HEAD');
  const run = runFallow(fixture, fixture.baseRef);
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  const diagnostic = report.workspace_diagnostics?.find(item => item.kind === 'source-parse-degraded');
  assert.equal(diagnostic?.degrades_analysis, true);
  const input = fixture.evidencePath('degraded.json');
  const artifact = fixture.evidencePath('degraded-artifact.json');
  writeFileSync(input, run.stdout);
  const classified = runReporter(fixture, input, run.status, fixture.baseRef, headRef, artifact);
  assert.equal(classified.status, 2, classified.stdout + classified.stderr);
  assert.match(classified.stdout, /Fallow reported degraded analysis/);
  assert.equal(existsSync(artifact), false);
}

test('real locked Fallow audits validate clean, warning, failure, zero-delta and malformed reports', () => {
  const fixture = createFallowFixture();
  const cases = [
    { label: 'clean', expected: 'pass', status: 0, source: fixture.existing.replace('console.log', 'console.info') },
    { label: 'warn', expected: 'warn', status: 0,
      source: fixture.existing.replace('  return -1;', '  if (x === 4) return 4;\n  return -1;'), positiveCounts: ['complexity_worsened'],
      examples: ['Worsened complexity: `src/index.js:1` — `choose`'] },
    { label: 'fail', expected: 'fail', status: 1, source: fixture.existing,
      additionalFiles: { 'src/unused.js': 'export const unused = 1;\n' }, positiveCounts: ['dead_code_introduced'],
      examples: ['Introduced dead code (`unused-file`): `src/unused.js`'] },
    { label: 'duplication', expected: 'warn', status: 0,
      source: `import { alpha } from './alpha.js';\nimport { beta } from './beta.js';\n${fixture.existing}\nconsole.log(alpha(1) + beta(2));\n`,
      additionalFiles: {
        'src/alpha.js': `export function alpha(input) {\n${Array.from({ length: 25 }, (_, i) => `  const item${i} = input + ${i};`).join('\n')}\n  return item24;\n}\n`,
        'src/beta.js': `export function beta(input) {\n${Array.from({ length: 25 }, (_, i) => `  const item${i} = input + ${i};`).join('\n')}\n  return item24;\n}\n`,
      }, positiveCounts: ['duplication_introduced'],
      examples: ['Introduced duplication: `src/alpha.js:1` and `src/beta.js:1`'] },
  ];
  try {
    for (const spec of cases) {
      const headRef = commitAuditHead(fixture, spec);
      verifyZeroDelta(fixture, spec.label, headRef);
      verifyChangedAudit(fixture, spec, headRef);
    }
    verifyDegradedAudit(fixture);
    verifyMalformedAudit(fixture);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
    rmSync(fixture.evidenceDir, { recursive: true, force: true });
  }
});
