import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { matchGlob, validateRule } from '../src/path-v1.mjs';

import { spawnSync, execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const fixture = JSON.parse(readFileSync(new URL('../src/path-v1.json', import.meta.url)));
test('v1 source matches the pinned release', () => {
  const source = readFileSync(new URL('../src/path-v1.mjs', import.meta.url));
  assert.equal(createHash('sha256').update(source).digest('hex'), fixture.sha256);
  assert.equal(fixture.cases.slice(0, 8).filter(c => new Set(Object.values(c.legacy)).size > 1).length, 5);
});
for (const { pattern, file, legacy, v1 } of fixture.cases) {
  test(`${file} vs ${pattern} legacy=${JSON.stringify(legacy)} v1=${v1}`, () => {
    assert.equal(matchGlob(file, pattern), legacy.drift);
    assert.equal(validateRule(pattern) ?? matchGlob(file, pattern), v1);
  });
}


test('instruction reports use Git snapshots and stable IDs without a vault', t => {
  const cwd = mkdtempSync(tmpdir() + '/instructions-');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c','user.name=Test','-c','user.email=test@example.invalid',
    '-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false', ...args], { cwd });
  const run = (base = 'HEAD^') => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/kb-drift-check.mjs', import.meta.url)),
      '--instructions','--strict','--base',base], { cwd, encoding: 'utf8' });
    const report = JSON.parse(result.stdout);
    assert.equal(result.status, report.exitCode);
    return report;
  };
  git('init','-q');
  mkdirSync(cwd + '/app');
  const note = '[guide](../doc.md) `./a.ts` `a.ts` `$DIR/a.ts` [remote](https://example.org) `link/x` `doc.md`';
  writeFileSync(cwd + '/app/CLAUDE.md',note);
  writeFileSync(cwd + '/AGENTS.md','`doc.md`');
  writeFileSync(cwd + '/app/a.ts','');
  writeFileSync(cwd + '/doc.md','');
  symlinkSync('/outside',cwd + '/app/link');
  git('add','.');
  git('commit','-qm','base');
  git('rm','app/a.ts');
  git('commit','-qm','remove file only');
  writeFileSync(cwd + '/app/a.ts','untracked');
  const first = run();
  assert.deepEqual(run(),first);
  assert.equal(first.exitCode,1);
  const schema = JSON.parse(readFileSync(new URL('../src/finding-v1.schema.json', import.meta.url)));
  assert.equal(first.schema, schema.properties.schema.const);
  for (const finding of first.findings) {
    for (const key of schema.properties.findings.items.required) assert.ok(key in finding);
  }
  assert.deepEqual(first.findings.map(f => f.status).sort(), ['candidate','invalid','unknown','unknown','valid','valid']);
  const missing = first.findings.find(f => f.status === 'invalid');
  assert.equal(missing.evidence.path,'app/a.ts');
  writeFileSync(cwd + '/app/CLAUDE.md','\n' + note);
  git('commit','-qam','move line');
  const moved = run();
  assert.equal(moved.exitCode,0);
  assert.equal(moved.findings.find(f => f.finding_id === missing.finding_id).change,'unchanged');
  assert.equal(run('absent').reason,'base_unavailable');
  assert.equal(run('absent').exitCode,2);
  git('add','app/a.ts');
  git('commit','-qm','restore');
  assert.equal(run().findings.find(f => f.finding_id === missing.finding_id).change,'resolved');
});
