import test from 'node:test';
import assert from 'node:assert/strict';
import { publish } from '../src/publish.mjs';
import { contracts } from '../src/contracts.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
test('update only the current bot summary and clear resolved failures', async () => {
  const head = 'a'.repeat(40),
    comments = [];
  const api = {
    head: () => head,
    comments: () => comments,
    create: (body) => comments.push({ author: 'bot', id: 1, body }),
    update: (id, body) => {
      assert.equal(id, 1);
      comments[0].body = body;
    },
  };
  const ctx = { enabled: true, approved: true, precisionMet: true, repo: 'a/b', number: 1, bot: 'bot' };
  const run = (count, sha = head) =>
    publish(JSON.stringify({ repo: 'a/b', number: 1, count, head: sha }), ctx, api);
  await run(2);
  assert.equal(await run(3, 'b'.repeat(40)), 'stale');
  await run(0);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /violations: 0/);
});
test('schema evidence does not imply consumer failure', (t) => {
  const dir = mkdtempSync(tmpdir() + '/oas-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const row = { level: 3, id: 'response-required-property-removed', operation: 'GET', path: '/orders' };
  writeFileSync(dir + '/out', JSON.stringify([row, { ...row, id: 'description-changed' }]));
  const result = contracts(dir + '/out', '1.11.7', 'orders', 'v1', 'v2');
  assert.equal(result.changes.length, 1);
  assert.equal(result.changes[0].consumerStatus, 'unknown');
  assert.equal(contracts(null, 'other').status, 'unknown');
});
