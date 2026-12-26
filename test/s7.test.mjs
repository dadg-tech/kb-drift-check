import { evaluatePolicy } from '../src/policy.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
test('only explicitly approved new violations can block', () => {
  const rows = [{ finding_id: 'id', change: 'new', status: 'invalid', rule: 'instruction-path' }];
  const opts = { mode: 'enforce', rules: ['instruction-path'] };
  assert.equal(evaluatePolicy(rows, opts).blocked, false);
  opts.owner = 'team';
  assert.equal(evaluatePolicy(rows, opts).blocked, true);
  assert.equal(evaluatePolicy(rows, { ...opts, mode: 'simulate' }).blocked, false);
  for (const status of ['candidate', 'unknown', 'valid'])
    assert.equal(evaluatePolicy([{ ...rows[0], status }], opts).blocked, false);
});
