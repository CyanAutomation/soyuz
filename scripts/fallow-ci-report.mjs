import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const count = value => Number.isSafeInteger(value) && value >= 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha = /^[0-9a-f]{40}$/;
const expectedVersion = '4.0.1';

function matchesHead(value, head) {
  return typeof value === 'string' && /^[0-9a-f]{7,40}$/.test(value) && head.startsWith(value);
}

function isAudit(report, base, head) {
  if (!report) return false;
  return [
    report.kind === 'audit',
    report.command === 'audit',
    report.protocol_version === 1,
    report.schema_version === 1,
    report.version === expectedVersion,
    ['pass', 'warn', 'fail'].includes(report.verdict),
    count(report.changed_files_count),
    report.base_ref === base,
    matchesHead(report.head_sha, head),
    report.attribution?.gate === 'new-only',
    hasValidOutputShape(report),
  ].every(Boolean);
}

function hasValidOutputShape(report) {
  return report.changed_files_count === 0 ? hasValidZeroDeltaShape(report) : hasValidChangedOutputShape(report);
}

function hasValidZeroDeltaShape(report) {
  return hasNoAnalysisSections(report) && hasValidTypeAware(report.type_aware)
    && hasValidOptionalDiagnostics(report.workspace_diagnostics) && hasNoOptionalFindings(report.findings);
}

function hasNoAnalysisSections(report) {
  return report.dead_code === undefined && report.duplication === undefined
    && report.health === undefined && report.architecture === undefined;
}

function hasValidOptionalDiagnostics(diagnostics) {
  return diagnostics === undefined || Array.isArray(diagnostics);
}

function hasNoOptionalFindings(findings) {
  return findings === undefined || (Array.isArray(findings) && findings.length === 0);
}

function hasValidChangedOutputShape(report) {
  return Array.isArray(report.workspace_diagnostics)
    && (report.findings === undefined || Array.isArray(report.findings))
    && hasValidAnalyses(report);
}

function hasValidDeadCode(section) {
  return record(section) && section.schema_version === 1 && section.version === expectedVersion
    && count(section.total_findings) && record(section.summary)
    && count(section.summary.total_findings) && Array.isArray(section.findings);
}

function hasValidDuplication(section) {
  return record(section) && section.schema_version === 1 && record(section.summary)
    && count(section.summary.total_findings) && Array.isArray(section.findings);
}

function hasValidHealth(section) {
  return record(section) && section.schema_version === 1 && record(section.summary)
    && count(section.summary.total_findings) && Array.isArray(section.sections) && Array.isArray(section.findings);
}

function hasValidArchitecture(section) {
  return record(section) && section.schema_version === 1 && count(section.total_findings)
    && Array.isArray(section.findings);
}

function hasValidTypeAware(section) {
  return record(section) && typeof section.enabled === 'boolean'
    && (section.version === null || typeof section.version === 'string');
}

function hasValidAnalyses(report) {
  return hasValidDeadCode(report.dead_code) && hasValidDuplication(report.duplication)
    && hasValidHealth(report.health) && hasValidArchitecture(report.architecture)
    && hasValidTypeAware(report.type_aware);
}

function hasValidAttribution(attribution) {
  if (!record(attribution)) return false;
  return attribution.gate === 'new-only' && attribution.worsened === 'warn'
    && [
      'dead_code_introduced', 'dead_code_inherited',
      'complexity_introduced', 'complexity_inherited', 'complexity_worsened',
      'duplication_introduced', 'duplication_inherited', 'duplication_demoted',
      'invalid_suppression_marker_introduced', 'invalid_suppression_marker_inherited',
      'invalid_threshold_override_introduced', 'invalid_threshold_override_inherited',
      'styling_introduced', 'styling_inherited', 'diff_risk_introduced',
    ].every(key => count(attribution[key]));
}

function hasValidSummary(summary) {
  return record(summary)
    && ['dead_code_findings', 'complexity_findings', 'duplication_clone_groups',
      'invalid_suppression_marker_findings', 'invalid_threshold_override_findings', 'total_findings']
      .every(key => count(summary[key]))
    && typeof summary.dead_code_has_errors === 'boolean'
    && (summary.max_cyclomatic === null || count(summary.max_cyclomatic))
    && record(summary.by_rule);
}

function hasConsistentZeroDelta(report) {
  if (report.changed_files_count !== 0) return true;
  return report.verdict === 'pass' && report.summary.total_findings === 0
    && [
      'dead_code_introduced', 'complexity_introduced', 'complexity_worsened',
      'duplication_introduced', 'duplication_demoted',
      'invalid_suppression_marker_introduced', 'invalid_threshold_override_introduced',
      'styling_introduced', 'diff_risk_introduced',
    ].every(key => report.attribution[key] === 0);
}

function isGateOutcome(outcome) {
  return record(outcome) && ['pass', 'warn', 'fail', 'skipped'].includes(outcome.status)
    && typeof outcome.enforced === 'boolean';
}

function hasConsistentGates(report, status) {
  const gates = report.gate_outcomes;
  if (!record(gates) || !Object.values(gates).every(isGateOutcome)) return false;
  const verdictGate = gates['audit-verdict'];
  const additionalFailure = Object.entries(gates).some(([key, outcome]) =>
    key !== 'audit-verdict' && ['fail', 'skipped'].includes(outcome.status) && outcome.enforced);
  return [
    status === (report.verdict === 'fail' ? 1 : 0),
    report.exit_code === status,
    verdictGate?.status === report.verdict,
    verdictGate?.enforced === true,
    !additionalFailure,
  ].every(Boolean);
}

export function classifyAudit(report, status, base, head) {
  const error = reason => ({ label: 'Audit execution error', reason, exit: 2 });
  if (status !== 0 && status !== 1) return error('Fallow exited with status ' + (Number.isSafeInteger(status) ? status : 'unknown') + '.');
  if (!sha.test(base) || !sha.test(head)) return error('Invalid comparison SHA.');
  if (!isAudit(report, base, head)) return error('Invalid or incomplete changed-code audit JSON.');
  if (!hasValidAttribution(report.attribution)) return error('Missing or invalid finding attribution.');
  if (!hasValidSummary(report.summary)) return error('Missing or invalid v4 audit summary counts.');
  if (!hasConsistentZeroDelta(report)) return error('Zero-delta audit report contains findings or introduced counts.');
  if (hasDegradedAnalysis(report)) return error('Fallow reported degraded analysis; the audit is unverified.');
  if (!hasConsistentGates(report, status)) return error('Fallow exit status or analysis gates disagree with the audit verdict.');
  return {
    label: { pass: 'Clean', warn: 'Warnings', fail: 'Introduced findings' }[report.verdict],
    reason: { pass: 'No counted findings in the audited scope.', warn: 'Advisory warnings require review.', fail: 'Introduced findings require review (advisory, not a merge gate).' }[report.verdict],
    exit: 0,
    report,
  };
}

const list = value => Array.isArray(value) ? value : [];

function hasDegradedAnalysis(report) {
  return [...list(report.workspace_diagnostics), ...list(report.dead_code?.workspace_diagnostics)]
    .some(diagnostic => record(diagnostic) && diagnostic.degrades_analysis === true);
}
const maxExamples = 10;

// Encode punctuation/control characters rather than letting PR-controlled
// identifiers inject Markdown or workflow commands.
function displayIdentifier(value) {
  if (typeof value !== 'string' || !value) return 'unknown';
  return value.slice(0, 160).replace(/[^A-Za-z0-9_./ -]/gu,
    character => '\\u{' + character.codePointAt(0).toString(16) + '}');
}

function location(file, line) {
  return { path: displayIdentifier(file), line: count(line) ? line : null };
}

function formatLocation({ path, line }) {
  return '`' + path + (line === null ? '' : ':' + line) + '`';
}

function findingDetails(finding) {
  return record(finding?.details) ? finding.details : {};
}

function findingAttribution(finding, details) {
  const attribution = details.attribution ?? finding?.attribution;
  if (attribution === 'worsened') return 'worsened';
  if (finding?.introduced === true || details.introduced === true || attribution === 'introduced') return 'introduced';
  return null;
}

function findingPath(finding, details) {
  return finding?.location?.path ?? details.path;
}

function findingLine(finding, details) {
  return finding?.location?.line ?? details.line;
}

function* complexityIdentities(report) {
  for (const finding of list(report.health?.findings)) {
    const details = findingDetails(finding);
    const attribution = findingAttribution(finding, details);
    const path = findingPath(finding, details);
    if (!attribution || typeof path !== 'string') continue;
    yield {
      kind: 'complexity', attribution,
      name: displayIdentifier(details.name ?? finding?.name),
      ...location(path, findingLine(finding, details)),
    };
  }
}

function duplicationLocations(finding, details) {
  const instances = list(details.instances).filter(instance => typeof instance?.file === 'string').slice(0, 2);
  if (instances.length) return instances.map(instance => location(instance.file, instance.start_line));
  const path = findingPath(finding, details);
  return typeof path === 'string' ? [location(path, findingLine(finding, details))] : [];
}

function* duplicationIdentities(report) {
  for (const finding of list(report.duplication?.findings)) {
    const details = findingDetails(finding);
    if (findingAttribution(finding, details) !== 'introduced') continue;
    const locations = duplicationLocations(finding, details);
    if (locations.length) yield { kind: 'duplication', attribution: 'introduced', locations };
  }
}

function* deadCodeIdentities(report) {
  for (const finding of list(report.dead_code?.findings)) {
    const details = findingDetails(finding);
    const path = findingPath(finding, details);
    if (findingAttribution(finding, details) !== 'introduced' || typeof path !== 'string') continue;
    yield {
      kind: 'dead_code', attribution: 'introduced', rule: displayIdentifier(finding?.rule),
      ...location(path, findingLine(finding, details)),
    };
  }
}

function* findingIdentities(report) {
  yield* complexityIdentities(report);
  yield* duplicationIdentities(report);
  yield* deadCodeIdentities(report);
}

function formatFinding(finding) {
  switch (finding.kind) {
    case 'complexity':
      return (finding.attribution === 'worsened' ? 'Worsened' : 'Introduced')
        + ' complexity: ' + formatLocation(finding) + ' — `' + finding.name + '`';
    case 'duplication':
      return 'Introduced duplication: ' + finding.locations.map(formatLocation).join(' and ');
    case 'dead_code':
      return 'Introduced dead code (`' + finding.rule + '`): ' + formatLocation(finding);
  }
}

function appendAuditSummary(lines, report) {
  const { attribution, changed_files_count } = report;
  lines.push('', 'Changed files: ' + changed_files_count, '',
    '| Analysis | Introduced | Inherited |', '| --- | ---: | ---: |');
  for (const [key, label] of [['dead_code', 'Dead code'], ['complexity', 'Complexity'], ['duplication', 'Duplication'], ['styling', 'Styling']]) {
    const measured = suffix => count(attribution[key + '_' + suffix]) ? attribution[key + '_' + suffix] : 'Not reported';
    lines.push('| ' + label + ' | ' + measured('introduced') + ' | ' + measured('inherited') + ' |');
  }
  if (count(attribution.complexity_worsened)) lines.push('', 'Worsened complexity: ' + attribution.complexity_worsened);
  if (count(attribution.diff_risk_introduced)) lines.push('', 'Introduced diff risks: ' + attribution.diff_risk_introduced);
  appendFindingExamples(lines, report);
  lines.push('', 'See the seven-day CI artifact for the complete raw report and exact PR context; inherited debt is not a merge gate.');
}

function appendFindingExamples(lines, report) {
  const examples = [], seenExamples = new Set();
  for (const finding of findingIdentities(report)) {
    const example = formatFinding(finding);
    if (seenExamples.has(example)) continue;
    if (examples.length === maxExamples) break;
    seenExamples.add(example);
    examples.push('- ' + example);
  }
  if (examples.length) lines.push('', 'Examples of introduced or worsened findings (up to 10):', '', ...examples);
}

// Retain Fallow's full raw report with the exact commits and PR refs it measured.
export function artifactReport(result, base, head, context) {
  const { report } = result;
  if (!report) throw new Error('Cannot retain an invalid audit.');
  const evidence = {
    kind: 'fallow-ci-audit-evidence', schema_version: 1,
    fallow_version: report.version, verdict: report.verdict,
    validated_base_sha: base, analyzed_head_sha: head,
    changed_files_count: report.changed_files_count,
    attribution: report.attribution, raw_report: report,
  };
  if (context) evidence.pull_request = context;
  return evidence;
}

export function summarize(result) {
  const lines = ['## Fallow: ' + result.label, '', result.reason];
  if (result.report) appendAuditSummary(lines, result.report);
  return lines.join('\n') + '\n';
}

function hasUniqueHead(prefix, expected) {
  try {
    // Fallow 4 emits an abbreviated SHA. Resolve it among commit objects only,
    // and require it to identify exactly the analyzed commit.
    const matches = execFileSync('git', ['rev-parse', '--disambiguate=' + prefix],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const objects = matches ? matches.split(/\s+/u) : [];
    const typed = objects.length
      ? execFileSync('git', ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
        encoding: 'utf8', input: objects.join('\n') + '\n', stdio: ['pipe', 'pipe', 'ignore'],
      }).trim().split(/\n/u).filter(line => line.endsWith(' commit')).map(line => line.slice(0, 40))
      : [];
    return typed.length === 1 && typed[0] === expected;
  } catch {
    return false;
  }
}

function hasText(value) {
  return typeof value === 'string' && value.length > 0 && !/[\u0000-\u001f\u007f]/u.test(value);
}

function isValidSource(source, head) {
  return record(source) && hasText(source.repository) && hasText(source.ref) && source.sha === head;
}

function isValidTarget(target) {
  return record(target) && hasText(target.repository) && hasText(target.ref) && sha.test(target.sha ?? '');
}

function isValidContext(context, base, head) {
  return record(context) && isValidSource(context.source, head) && isValidTarget(context.target)
    && context.merge_base_sha === base && context.analyzed_head_sha === head;
}

function logSummary(summary) {
  console.log(summary);
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  try {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  } catch {
    console.log('::warning::Could not write Fallow job summary; verdict preserved in the audit log.');
  }
}

function logProtected(value) {
  // Disable workflow commands for PR-controlled paths/messages in raw output.
  const token = randomUUID();
  console.log('::stop-commands::' + token);
  try {
    console.log(value);
  } finally {
    console.log('::' + token + '::');
  }
}

function readValidContext(contextFile, base, head) {
  if (!contextFile) return { valid: true };
  try {
    const context = JSON.parse(readFileSync(contextFile, 'utf8'));
    return isValidContext(context, base, head) ? { valid: true, context } : { valid: false };
  } catch {
    return { valid: false };
  }
}

function validatedResult(file, status, base, head, contextFile) {
  const contextResult = readValidContext(contextFile, base, head);
  if (!contextResult.valid) {
    return { label: 'Audit execution error', reason: 'PR source, target, merge base, or analyzed HEAD does not match the audit context.', exit: 2 };
  }
  let report;
  try { report = JSON.parse(readFileSync(file, 'utf8')); } catch { /* classify incomplete output */ }
  const result = classifyAudit(report, /^\d+$/.test(status ?? '') ? Number(status) : 2, base, head);
  if (result.report && !hasUniqueHead(result.report.head_sha, head)) {
    return { label: 'Audit execution error', reason: 'Reported head SHA does not uniquely resolve to the expected commit.', exit: 2 };
  }
  return contextResult.context ? { ...result, context: contextResult.context } : result;
}

function retainArtifact(result, artifact, base, head) {
  if (!result.report || !artifact) return result;
  try {
    // Only validated, exact-head reports are retained. An existing path is
    // not overwritten, since it might contain stale or untrusted content.
    writeFileSync(artifact, JSON.stringify(artifactReport(result, base, head, result.context), null, 2) + '\n', {
      mode: 0o600, flag: 'wx',
    });
    return result;
  } catch {
    return { label: 'Audit execution error', reason: 'Cannot retain validated audit report.', exit: 2 };
  }
}

function logDiagnostics(file) {
  if (!file) return true;
  try {
    const diagnostics = readFileSync(file, 'utf8');
    if (diagnostics) logProtected(diagnostics);
    return true;
  } catch {
    return false;
  }
}

function main() {
  const [file, status, base, head, artifact, diagnostics, contextFile] = process.argv.slice(2);
  const result = logDiagnostics(diagnostics)
    ? retainArtifact(validatedResult(file, status, base, head, contextFile), artifact, base, head)
    : { label: 'Audit execution error', reason: 'Cannot read audit diagnostics.', exit: 2 };
  logSummary(summarize(result));
  if (result.report) logProtected(JSON.stringify(result.report, null, 2));
  if (result.exit) console.log('::error::' + result.reason);
  else if (result.label !== 'Clean') console.log('::warning::Fallow ' + result.label + '. Review the audit report.');
  process.exitCode = result.exit;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

