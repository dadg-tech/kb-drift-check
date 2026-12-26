import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { instructionReport } from '../src/instructions.mjs';

test('only active exceptions in the base suppress a new finding', (t) => {
  const root = mkdtempSync(tmpdir() + '/exceptions-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.org',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { cwd: root },
    );
  git('init', '-q');
  function commit(text, exceptions) {
    writeFileSync(root + '/AGENTS.md', text);
    writeFileSync(root + '/.kb-drift-exceptions.json', JSON.stringify(exceptions));
    git('add', '.');
    git('commit', '-qm', 'fixture');
  }
  const run = () => instructionReport(root, { strict: true, newOnly: true });
  commit('', []);
  commit('[missing](x.md)', []);
  const rule = {
    scope: run().findings[0].finding_id,
    rule: 'instruction-path',
    reason: 'pending',
    owner: 'team',
    expires: '2099-01-01',
  };
  commit('', [{ ...rule, expires: '2001-01-01' }]);
  commit('[missing](x.md)', [rule]);
  assert.equal(run().exitCode, 1);
  commit('', [rule]);
  commit('[missing](x.md)', []);
  assert.equal(run().counts.suppressed, 1);
  assert.equal(run().exitCode, 0);
  writeFileSync(root + '/.gitignore', '/generated/\n');
  commit('[local](generated)', []);
  const ignored = instructionReport(root, { strict: true });
  assert.equal(ignored.findings.find((f) => f.evidence.path === 'generated').status, 'candidate');
  assert.equal(ignored.exitCode, 0);
});
