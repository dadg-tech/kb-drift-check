import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertRef, getRepoInfo } from './git.mjs';
import { instructionReport } from './instructions.mjs';

const env = process.env;
const summary = text => appendFileSync(env.GITHUB_STEP_SUMMARY, '### KB Drift Check\n\n' + text + '\n');
try {
  const root = getRepoInfo(env.KB_DRIFT_REPO || '.').root;
  if (!root) throw new Error('Missing repository');
  const base = env.KB_DRIFT_BASE || env.KB_DRIFT_EVENT_BASE;
  const head = env.KB_DRIFT_HEAD || env.KB_DRIFT_EVENT_HEAD || 'HEAD';
  if (base) assertRef(base, 'base');
  assertRef(head, 'head');
  const report = instructionReport(root, {
    policy: JSON.parse(env.KB_DRIFT_POLICY || '{}'),
    project: env.KB_DRIFT_PROJECT, head, base: base || undefined,
    mergeBase: Boolean(!env.KB_DRIFT_BASE && env.KB_DRIFT_EVENT_HEAD && base),
    newOnly: env.KB_DRIFT_NEW_ONLY === 'true', strict: env.KB_DRIFT_STRICT === 'true',
  });
  const file = join(mkdtempSync(join(env.RUNNER_TEMP, 'kb-drift-')), 'findings.json');
  writeFileSync(file, JSON.stringify(report) + '\n', { mode: 0o600 });
  appendFileSync(env.GITHUB_OUTPUT, 'report=' + file + '\n');
  const count = report.findings.filter(f => !f.suppressed && f.change === 'new' && f.status === 'invalid').length;
  summary(report.exitCode === 2 ? 'Comparison unavailable. Check the base revision.' : 'New violations: ' + count);
  process.exitCode = report.exitCode;
} catch {
  summary('Check failed. Verify repository access and Git history.');
  process.exitCode = 2;
}
