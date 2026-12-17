import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EMPTY_TREE_HASH } from '../src/git.mjs';
import { matchGlob } from '../src/glob.mjs';
import { extractBodyRefs } from '../src/vault.mjs';

const CLI_PATH = fileURLToPath(new URL('../bin/kb-drift-check.mjs', import.meta.url));
const PROJECT_ROOT = path.dirname(path.dirname(CLI_PATH));
const NO_PROJECT_PATH = '/nonexistent/kb-drift-check/orders-api';

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

const CONTRACT_NOTE = `---
id: contracts/order-events
kind: contract
title: Order Events Contract
projects: [orders-api, billing-worker]
status: active
watched_paths:
  orders-api:
    - src/events/**
  billing-worker:
    - src/consumers/**
---

## Boundary
- Producer: \`orders-api\` publishes order events.
- Consumer: \`billing-worker\` owns invoices.
`;

const PROJECT_NOTE = `---
id: projects/orders-api
kind: project
title: Orders API
projects: [orders-api]
status: active
---

## Code Pointers
- \`deploy/docker-compose.yml\` - API, Postgres, Redis.
`;

const GOTCHA_NOTE = `---
id: gotchas/compose-rollback-image-tag
kind: gotcha
title: "Gotcha: Compose Rollback Pulls :latest Again"
projects: [orders-api]
status: active
watched_paths:
  orders-api:
    - deploy/docker-compose.yml
---

## Invariants
- Set \`API_IMAGE_TAG\` before every deploy.
`;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-drift-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

function makeDir(root, relative) {
  const dir = path.join(root, relative);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeFile(root, relative, content) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: GIT_ENV,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function initRepo(dir) {
  git(dir, ['init', '-q', '-b', 'main']);
  return dir;
}

function commitAll(repo, message) {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', message]);
  return git(repo, ['rev-parse', 'HEAD']);
}

function runCli(args, { cwd = PROJECT_ROOT, env = {} } = {}) {
  const cleanEnv = { ...process.env };
  for (const key of ['KB_VAULT_DIR', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) {
    delete cleanEnv[key];
  }
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') cleanEnv[key] = value;
  }

  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    env: cleanEnv,
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function parseJsonStdout(result) {
  assert.notEqual(result.stdout.trim(), '', `expected JSON on stdout, stderr: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function registryYaml({ rootPath = NO_PROJECT_PATH, remote = '' } = {}) {
  return `version: 1
vault_name: test-vault
projects:
  - slug: orders-api
    name: Orders API
    root_path: ${JSON.stringify(rootPath)}
    remote: ${JSON.stringify(remote)}
    cbm_project: orders-api
  - slug: billing-worker
    name: Billing Worker
    root_path: "/nonexistent/kb-drift-check/billing-worker"
    remote: ""
    cbm_project: billing-worker
`;
}

function makeMappedProjectFixture(t) {
  const tmp = tempDir(t);
  const repo = makeDir(tmp, 'orders-api');
  initRepo(repo);
  writeFile(repo, 'README.md', '# Orders API\n');
  writeFile(repo, 'src/unrelated.ts', 'export const version = 1;\n');
  writeFile(repo, 'src/events/envelope.ts', 'export const eventVersion = 1;\n');
  writeFile(repo, 'deploy/docker-compose.yml', 'services:\n  api:\n    image: api:1\n');
  const base = commitAll(repo, 'initial');

  const vault = makeDir(tmp, 'vault');
  writeFile(vault, 'registry.yaml', registryYaml({ rootPath: repo }));
  writeFile(vault, 'contracts/order-events.md', CONTRACT_NOTE);
  writeFile(vault, 'projects/orders-api.md', PROJECT_NOTE);
  writeFile(vault, 'gotchas/compose-rollback-image-tag.md', GOTCHA_NOTE);

  return { tmp, repo, vault, base };
}

function makeUnmappedRepo(t) {
  const tmp = tempDir(t);
  const repo = makeDir(tmp, 'fixture-repo');
  initRepo(repo);
  writeFile(repo, 'README.md', '# Fixture\n');
  writeFile(repo, 'src/unrelated.ts', 'export const version = 1;\n');
  const base = commitAll(repo, 'initial');
  return { tmp, repo, base };
}

test('clean diff: unrelated changes in an unmapped repository do not drift notes', (t) => {
  const { tmp, repo, base } = makeUnmappedRepo(t);
  writeFile(repo, 'src/unrelated.ts', 'export const version = 2;\n');
  commitAll(repo, 'unrelated change');

  const vault = makeDir(tmp, 'vault');
  writeFile(vault, 'registry.yaml', registryYaml());
  writeFile(vault, 'contracts/order-events.md', CONTRACT_NOTE);
  writeFile(vault, 'projects/orders-api.md', PROJECT_NOTE);
  writeFile(vault, 'gotchas/compose-rollback-image-tag.md', GOTCHA_NOTE);

  const text = runCli(['--vault', vault, '--repo', repo, '--base', base, '--head', 'HEAD'], { cwd: repo });
  assert.equal(text.code, 0);
  assert.equal(text.stderr, '');
  assert.match(text.stdout, /clean/);
  assert.match(text.stdout, /no drift/);

  const json = runCli(['--vault', vault, '--repo', repo, '--base', base, '--format', 'json'], { cwd: repo });
  assert.equal(json.code, 0);
  assert.equal(json.stderr, '');
  const report = parseJsonStdout(json);
  assert.equal(report.ok, true);
  assert.equal(report.drift, false);
  assert.equal(report.exitCode, 0);
  assert.deepEqual(report.changedFiles, ['src/unrelated.ts']);
  assert.deepEqual(report.drifted, []);
  assert.deepEqual(report.summary, { changedFiles: 1, notesScanned: 3, driftedNotes: 0 });

  // --files=value parses inline, and explicit files work without using git.
  const inline = runCli(['--vault', vault, '--repo', repo, '--files=README.md']);
  assert.equal(inline.code, 0);
  assert.match(inline.stdout, /no drift/);
});

test('drifted contract and project-wide notes are reported in text output', (t) => {
  const { repo, vault, base } = makeMappedProjectFixture(t);
  writeFile(repo, 'src/events/envelope.ts', 'export const eventVersion = 2;\n');
  writeFile(repo, 'src/unrelated.ts', 'export const version = 2;\n');
  commitAll(repo, 'change event envelope');

  const result = runCli(['--vault', vault, '--repo', repo, '--base', base, '--head', 'HEAD'], { cwd: repo });
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /2 notes may be stale/);
  assert.match(result.stdout, /kb:\/\/contracts\/order-events - Order Events Contract/);
  assert.match(result.stdout, /kb:\/\/projects\/orders-api - Orders API/);
  assert.match(result.stdout, /globs?: src\/events\/\*\*/);
  assert.match(result.stdout, /project: orders-api/);
  assert.doesNotMatch(result.stdout, /kb:\/\/gotchas\/compose-rollback-image-tag/);
});

test('body references match without frontmatter globs, ignore fenced code, and honor KB_VAULT_DIR', (t) => {
  const { tmp, repo } = makeUnmappedRepo(t);
  const vault = makeDir(tmp, 'vault');
  writeFile(vault, 'registry.yaml', registryYaml());
  writeFile(
    vault,
    'projects/orders-api.md',
    `---
id: projects/orders-api
kind: project
title: Orders API
projects: [orders-api]
---

## Code Pointers
- \`src/orders/service.ts\` - state transitions.
- \`deploy/\` - deployment configuration.
- \`package.json\` - scripts.
Plain pointer: docs/guide.md.

\`\`\`text
src/ignored/fenced.ts
\`\`\`
`
  );
  writeFile(
    vault,
    'contracts/payments.md',
    `---
id: contracts/payments
kind: contract
title: Payments Contract
projects: [payments-api]
---

Payments are charged in \`src/payments/charge.ts\`.
`
  );

  const files = [
    'src/orders/service.ts',
    'deploy/docker-compose.yml',
    'package.json',
    'docs/guide.md',
    'src/payments/charge.ts',
    'src/orders/other.ts',
    'README.md',
    'src/ignored/fenced.ts',
  ];

  const result = runCli(['--repo', repo, '--files', files.join(','), '--format', 'json'], {
    cwd: repo,
    env: { KB_VAULT_DIR: vault },
  });
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const report = parseJsonStdout(result);
  assert.equal(report.vault, vault);

  const byUri = new Map(report.drifted.map((note) => [note.uri, note]));
  assert.deepEqual([...byUri.keys()], ['kb://contracts/payments', 'kb://projects/orders-api']);

  const projectFiles = [...new Set(byUri.get('kb://projects/orders-api').matches.map((match) => match.file))];
  assert.deepEqual(projectFiles, ['src/orders/service.ts', 'deploy/docker-compose.yml', 'package.json', 'docs/guide.md']);
  assert.ok(byUri.get('kb://projects/orders-api').matches.every((match) => match.reason === 'body'));
  assert.deepEqual(
    byUri.get('kb://projects/orders-api').matches.map((match) => match.pattern),
    ['src/orders/service.ts', 'deploy/**', 'package.json', 'docs/guide.md']
  );

  const payments = byUri.get('kb://contracts/payments');
  assert.deepEqual(payments.matches, [
    { file: 'src/payments/charge.ts', reason: 'body', pattern: 'src/payments/charge.ts' },
  ]);
});

test('glob matching handles **, *, ?, braces, classes, basename patterns, and directories', () => {
  const cases = [
    ['src/events/a.ts', 'src/events/**', true],
    ['src/events/nested/a.ts', 'src/events/**', true],
    ['src/events', 'src/events/**', true],
    ['src/events-old/a.ts', 'src/events/**', false],
    ['src/foo.ts', 'src/**/*.ts', true],
    ['src/a/b/foo.ts', 'src/**/*.ts', true],
    ['src/foo.js', 'src/**/*.ts', false],
    ['docs/guide.md', '*.md', true],
    ['README.md', '*.md', true],
    ['src/orders/service.ts', 'src/orders/service.{ts,js}', true],
    ['src/orders/service.js', 'src/orders/service.{ts,js}', true],
    ['src/orders/service.py', 'src/orders/service.{ts,js}', false],
    ['src/a1.ts', 'src/a[0-9].ts', true],
    ['src/ab.ts', 'src/a[0-9].ts', false],
    ['src/a.ts', 'src/?.ts', true],
    ['src/a/b.ts', 'src/?.ts', false],
    ['baz.md', '**/*.md', true],
    ['foo/bar/baz.md', '**/*.md', true],
    ['src\\events\\a.ts', 'src/events/**', true],
    ['src/events/a.ts', './src/events/', true],
    ['src/other/a.ts', 'src/events/', false],
  ];

  for (const [file, pattern, expected] of cases) {
    assert.equal(matchGlob(file, pattern), expected, `${file} vs ${pattern}`);
  }

  assert.deepEqual(
    extractBodyRefs(
      'Use `src/a.ts`, `deploy/`, `package.json`, `kb://contracts/x`, and `npm test`.\n' +
        'Plain docs/guide.md and https://example.com/a/b.\n' +
        '```sh\nsrc/ignored.ts\n```\n'
    ),
    ['src/a.ts', 'deploy/**', 'package.json', 'docs/guide.md']
  );
});

test('--staged inspects only the index, not unstaged working tree changes', (t) => {
  const { repo, vault } = makeMappedProjectFixture(t);

  writeFile(repo, 'src/events/envelope.ts', 'export const eventVersion = 2;\n');
  writeFile(repo, 'src/unrelated.ts', 'export const version = 2;\n');

  const unstaged = runCli(['--vault', vault, '--repo', repo, '--staged', '--format', 'json'], { cwd: repo });
  assert.equal(unstaged.code, 0);
  const unstagedReport = parseJsonStdout(unstaged);
  assert.equal(unstagedReport.mode, 'staged');
  assert.equal(unstagedReport.range, null);
  assert.deepEqual(unstagedReport.changedFiles, []);
  assert.equal(unstagedReport.drift, false);

  git(repo, ['add', 'src/events/envelope.ts']);
  const staged = runCli(['--vault', vault, '--repo', repo, '--staged', '--format', 'json'], { cwd: repo });
  assert.equal(staged.code, 0);
  assert.equal(staged.stderr, '');
  const report = parseJsonStdout(staged);
  assert.deepEqual(report.changedFiles, ['src/events/envelope.ts']);
  assert.equal(report.drift, true);
  assert.deepEqual(
    report.drifted.map((note) => note.uri),
    ['kb://contracts/order-events', 'kb://projects/orders-api']
  );
});

test('--strict returns 1 on drift and 0 when clean or non-strict', (t) => {
  const { tmp, repo, base } = makeUnmappedRepo(t);
  const vault = makeDir(tmp, 'vault');
  writeFile(vault, 'registry.yaml', registryYaml());
  writeFile(vault, 'contracts/order-events.md', CONTRACT_NOTE);

  const clean = runCli(['--vault', vault, '--repo', repo, '--files', 'README.md', '--strict'], { cwd: repo });
  assert.equal(clean.code, 0);
  assert.match(clean.stdout, /no drift/);

  writeFile(repo, 'src/events/envelope.ts', 'export const eventVersion = 2;\n');
  commitAll(repo, 'add event envelope');

  const warning = runCli(['--vault', vault, '--repo', repo, '--base', base, '--format', 'json'], { cwd: repo });
  assert.equal(warning.code, 0);
  assert.equal(parseJsonStdout(warning).exitCode, 0);

  const strict = runCli(['--vault', vault, '--repo', repo, '--base', base, '--strict'], { cwd: repo });
  assert.equal(strict.code, 1);
  assert.equal(strict.stderr, '');
  assert.match(strict.stdout, /kb:\/\/contracts\/order-events/);

  const strictJson = runCli(
    ['--vault', vault, '--repo', repo, '--base', base, '--strict', '--format', 'json'],
    { cwd: repo }
  );
  assert.equal(strictJson.code, 1);
  const report = parseJsonStdout(strictJson);
  assert.equal(report.strict, true);
  assert.equal(report.exitCode, 1);
  assert.equal(report.drift, true);
});

test('--format json reports schema, project mapping, match reasons, and range', (t) => {
  const { repo, vault, base } = makeMappedProjectFixture(t);
  writeFile(repo, 'src/events/envelope.ts', 'export const eventVersion = 2;\n');
  commitAll(repo, 'change event envelope');

  const result = runCli(
    ['--vault', vault, '--repo', repo, '--base', base, '--head', 'HEAD', '--strict', '--format', 'json'],
    { cwd: repo }
  );
  assert.equal(result.code, 1);
  assert.equal(result.stderr, '');
  const report = parseJsonStdout(result);

  assert.equal(report.ok, false);
  assert.equal(report.drift, true);
  assert.equal(report.strict, true);
  assert.equal(report.exitCode, 1);
  assert.equal(report.mode, 'range');
  assert.equal(report.vault, vault);
  assert.equal(report.repo, repo);
  assert.equal(report.project, 'orders-api');
  assert.deepEqual(report.range, { base, head: 'HEAD' });
  assert.deepEqual(report.changedFiles, ['src/events/envelope.ts']);
  assert.deepEqual(report.summary, { changedFiles: 1, notesScanned: 3, driftedNotes: 2 });

  const byUri = new Map(report.drifted.map((note) => [note.uri, note]));
  assert.deepEqual([...byUri.keys()], ['kb://contracts/order-events', 'kb://projects/orders-api']);

  const contract = byUri.get('kb://contracts/order-events');
  assert.equal(contract.id, 'contracts/order-events');
  assert.equal(contract.kind, 'contract');
  assert.equal(contract.title, 'Order Events Contract');
  assert.equal(contract.path, 'contracts/order-events.md');
  assert.deepEqual(contract.projects, ['orders-api', 'billing-worker']);
  assert.deepEqual(contract.matches, [
    { file: 'src/events/envelope.ts', reason: 'glob', pattern: 'src/events/**' },
  ]);

  const project = byUri.get('kb://projects/orders-api');
  assert.deepEqual(project.matches, [
    { file: 'src/events/envelope.ts', reason: 'project', pattern: 'orders-api' },
  ]);
});

test('--format github emits escaped ::warning commands and stays silent when clean', (t) => {
  const { repo, vault, base } = makeMappedProjectFixture(t);
  // Keep only the contract so the annotation output is deterministic.
  fs.rmSync(path.join(vault, 'projects'), { recursive: true, force: true });
  fs.rmSync(path.join(vault, 'gotchas'), { recursive: true, force: true });

  writeFile(repo, 'src/events/envelope.ts', 'export const eventVersion = 2;\n');
  commitAll(repo, 'change event envelope');

  const result = runCli(
    ['--vault', vault, '--repo', repo, '--base', base, '--format', 'github'],
    { cwd: repo }
  );
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines.length, 1);
  assert.match(
    lines[0],
    /^::warning file=contracts\/order-events\.md,title=kb-drift-check%3A kb%3A\/\/contracts\/order-events may be stale::/
  );
  assert.match(lines[0], /kb:\/\/contracts\/order-events may be stale: 1 changed file matched/);
  assert.match(lines[0], /src\/events\/envelope\.ts \(glob: src\/events\/\*\*\)/);

  const clean = runCli(
    ['--vault', vault, '--repo', repo, '--files', 'README.md', '--format', 'github'],
    { cwd: repo }
  );
  assert.equal(clean.code, 0);
  assert.equal(clean.stdout, '');
  assert.equal(clean.stderr, '');
});

test('frontmatter aliases paths, watch, files, globs, and watched_paths are matched and project-scoped', (t) => {
  const tmp = tempDir(t);
  const repo = makeDir(tmp, 'fixture-repo');
  const vault = makeDir(tmp, 'vault');
  writeFile(vault, 'registry.yaml', registryYaml());

  writeFile(
    vault,
    'contracts/a-paths.md',
    `---
id: contracts/a-paths
title: A Paths
projects: [orders-api]
paths:
  - src/events/**
  - "src/orders/service.{ts,js}"
---
A paths body.
`
  );
  writeFile(
    vault,
    'contracts/b-watch.md',
    `---
id: contracts/b-watch
title: B Watch
projects: [billing-worker]
watch:
  billing-worker:
    - src/consumers/**
---
B watch body.
`
  );
  writeFile(
    vault,
    'contracts/c-files.md',
    `---
id: contracts/c-files
title: C Files
files: ["docs/**/*.md", "*.toml"]
---
C files body.
`
  );
  writeFile(
    vault,
    'contracts/d-globs.md',
    `---
id: contracts/d-globs
title: D Globs
globs:
  - tools/**/*.mjs
---
D globs body.
`
  );
  writeFile(
    vault,
    'contracts/e-watched.md',
    `---
id: contracts/e-watched
title: E Watched
projects: [orders-api, billing-worker]
watched_paths:
  orders-api:
    - deploy/docker-compose.yml
  billing-worker:
    - src/consumers/**
---
E watched body.
`
  );

  const files = [
    'src/events/deep/a.ts',
    'src/events2/skip.ts',
    'src/orders/service.ts',
    'src/orders/service.js',
    'src/orders/service.py',
    'docs/guide/intro.md',
    'docs/README.txt',
    'config.toml',
    'nested/config.toml',
    'tools/release/build.mjs',
    'tools/release/build.js',
    'src/consumers/x.ts',
    'deploy/docker-compose.yml',
    'src/unrelated.txt',
  ];

  const result = runCli(
    ['--vault', vault, '--repo', repo, '--project', 'orders-api', '--files', files.join(','), '--format', 'json'],
    { cwd: repo }
  );
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const report = parseJsonStdout(result);
  assert.equal(report.project, 'orders-api');

  const grouped = new Map(
    report.drifted.map((note) => [note.uri, [...new Set(note.matches.map((match) => match.file))]])
  );
  assert.deepEqual(
    [...grouped.keys()],
    ['kb://contracts/a-paths', 'kb://contracts/c-files', 'kb://contracts/d-globs', 'kb://contracts/e-watched']
  );
  assert.deepEqual(grouped.get('kb://contracts/a-paths'), [
    'src/events/deep/a.ts',
    'src/orders/service.ts',
    'src/orders/service.js',
  ]);
  assert.deepEqual(grouped.get('kb://contracts/c-files'), [
    'docs/guide/intro.md',
    'config.toml',
    'nested/config.toml',
  ]);
  assert.deepEqual(grouped.get('kb://contracts/d-globs'), ['tools/release/build.mjs']);
  assert.deepEqual(grouped.get('kb://contracts/e-watched'), ['deploy/docker-compose.yml']);
  assert.equal(grouped.has('kb://contracts/b-watch'), false);
});

test('no-vault and missing-vault are configuration errors with exit code 2', (t) => {
  const { repo } = makeUnmappedRepo(t);

  const missing = runCli(['--repo', repo, '--files', 'README.md'], { cwd: repo });
  assert.equal(missing.code, 2);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /no vault configured/);
  assert.match(missing.stderr, /--vault/);
  assert.match(missing.stderr, /KB_VAULT_DIR/);

  const missingJson = runCli(['--repo', repo, '--files', 'README.md', '--format', 'json'], { cwd: repo });
  assert.equal(missingJson.code, 2);
  assert.equal(missingJson.stdout, '');
  const error = parseJsonStdout({ stdout: missingJson.stderr, stderr: '' });
  assert.equal(error.ok, false);
  assert.equal(error.exitCode, 2);
  assert.match(error.error, /no vault configured/);

  const nonexistent = runCli(
    ['--vault', path.join(repo, 'does-not-exist'), '--repo', repo, '--files', 'README.md'],
    { cwd: repo }
  );
  assert.equal(nonexistent.code, 2);
  assert.match(nonexistent.stderr, /vault directory not found/);
});

test('usage errors, invalid refs, and non-git repositories exit 2', (t) => {
  const tmp = tempDir(t);
  const repo = makeDir(tmp, 'fixture-repo');
  const vault = makeDir(tmp, 'vault');

  const unknown = runCli(['--vault', vault, '--bogus']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /unknown option: --bogus/);

  const badFormat = runCli(['--vault', vault, '--files', 'README.md', '--format', 'yaml']);
  assert.equal(badFormat.code, 2);
  assert.match(badFormat.stderr, /invalid --format/);

  const conflict = runCli(['--vault', vault, '--staged', '--files', 'README.md']);
  assert.equal(conflict.code, 2);
  assert.match(conflict.stderr, /cannot be combined/);

  const headOnly = runCli(['--vault', vault, '--head', 'HEAD']);
  assert.equal(headOnly.code, 2);
  assert.match(headOnly.stderr, /--head requires --base/);

  const badRef = runCli(['--vault', vault, '--base=--bad', '--repo', repo]);
  assert.equal(badRef.code, 2);
  assert.match(badRef.stderr, /must not start with "-"/);

  const notGit = runCli(['--vault', vault, '--repo', repo, '--base', 'HEAD~1', '--head', 'HEAD']);
  assert.equal(notGit.code, 2);
  assert.match(notGit.stderr, /not a git repository/);
});

test('with no selection, defaults to the latest commit (root commit included) and current directory', (t) => {
  const tmp = tempDir(t);
  const repo = makeDir(tmp, 'fixture-repo');
  initRepo(repo);
  writeFile(repo, 'README.md', '# Root commit\n');
  writeFile(repo, 'src/events/root.ts', 'export const rootEvent = true;\n');
  commitAll(repo, 'root commit');

  const vault = makeDir(tmp, 'vault');
  writeFile(vault, 'registry.yaml', registryYaml());
  writeFile(vault, 'contracts/order-events.md', CONTRACT_NOTE);

  const result = runCli(['--vault', vault, '--format', 'json'], { cwd: repo });
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const report = parseJsonStdout(result);
  assert.equal(report.mode, 'range');
  assert.deepEqual(report.range, { base: EMPTY_TREE_HASH, head: 'HEAD' });
  assert.deepEqual(report.changedFiles, ['README.md', 'src/events/root.ts']);
  assert.equal(report.drifted.length, 1);
  assert.equal(report.drifted[0].uri, 'kb://contracts/order-events');
  assert.deepEqual(report.drifted[0].matches, [
    { file: 'src/events/root.ts', reason: 'glob', pattern: 'src/events/**' },
  ]);
});

test('project mapping falls back to git remote and repository basename', (t) => {
  const tmp = tempDir(t);

  // Remote match: registry root_path points elsewhere, remote matches origin.
  const remoteRepo = makeDir(tmp, 'checkout');
  initRepo(remoteRepo);
  git(remoteRepo, ['remote', 'add', 'origin', 'git@github.com:acme/orders-api.git']);
  writeFile(remoteRepo, 'README.md', '# Orders\n');
  commitAll(remoteRepo, 'initial');

  const remoteVault = makeDir(tmp, 'vault-remote');
  writeFile(
    remoteVault,
    'registry.yaml',
    registryYaml({ rootPath: '/nonexistent/kb-drift-check/orders-api', remote: 'https://github.com/acme/orders-api.git' })
  );
  writeFile(
    remoteVault,
    'projects/orders-api.md',
    `---
id: projects/orders-api
kind: project
title: Orders API
projects: [orders-api]
---
No file pointers here.
`
  );

  const byRemote = runCli(
    ['--vault', remoteVault, '--repo', remoteRepo, '--files', 'README.md', '--format', 'json'],
    { cwd: remoteRepo }
  );
  assert.equal(byRemote.code, 0);
  const remoteReport = parseJsonStdout(byRemote);
  assert.equal(remoteReport.project, 'orders-api');
  assert.deepEqual(remoteReport.drifted.map((note) => note.uri), ['kb://projects/orders-api']);

  // Basename match: no registry path/remote match, directory is named after the slug.
  const basenameRepo = makeDir(tmp, 'orders-api');
  const basenameVault = makeDir(tmp, 'vault-basename');
  writeFile(basenameVault, 'registry.yaml', registryYaml({ rootPath: '/nonexistent/kb-drift-check/orders-api' }));
  writeFile(
    basenameVault,
    'projects/orders-api.md',
    `---
id: projects/orders-api
kind: project
title: Orders API
projects: [orders-api]
---
No file pointers here.
`
  );

  const byBasename = runCli(
    ['--vault', basenameVault, '--repo', basenameRepo, '--files', 'README.md', '--format', 'json'],
    { cwd: tmp }
  );
  assert.equal(byBasename.code, 0);
  const basenameReport = parseJsonStdout(byBasename);
  assert.equal(basenameReport.project, 'orders-api');
  assert.deepEqual(basenameReport.drifted[0].matches, [
    { file: 'README.md', reason: 'project', pattern: 'orders-api' },
  ]);
});

test('pathological repeated wildcard patterns finish quickly and collapse safely', () => {
  const doubleStarPattern = `${'**/'.repeat(40)}x.ts`;
  const doubleStarFile = `${'dir/'.repeat(60)}file.js`;
  let started = performance.now();
  assert.equal(matchGlob(doubleStarFile, doubleStarPattern), false);
  assert.ok(performance.now() - started < 50, 'repeated ** glob should finish in <50ms');

  const singleStarPattern = `${'*a'.repeat(40)}z`;
  const singleStarFile = `${'a'.repeat(120)}b`;
  started = performance.now();
  assert.equal(matchGlob(singleStarFile, singleStarPattern), false);
  assert.ok(performance.now() - started < 50, 'repeated * glob should finish in <50ms');

  assert.equal(matchGlob('src/a/b.ts', 'src/**/**/**/b.ts'), true);
  assert.equal(matchGlob('src/a/b.ts', 'src/**/**/**/c.ts'), false);
  assert.equal(matchGlob('src/a/b.ts', 'src/**/*/**/b.ts'), true);
});

test('bracketed route paths referenced in note bodies match literally', (t) => {
  const { tmp, repo } = makeUnmappedRepo(t);
  const vault = makeDir(tmp, 'vault');
  writeFile(vault, 'registry.yaml', registryYaml());
  writeFile(
    vault,
    'projects/orders-api.md',
    `---
id: projects/orders-api
kind: project
title: Orders API
projects: [orders-api]
---

Route page: \`app/[id]/page.ts\`.
`
  );

  const result = runCli(
    ['--vault', vault, '--repo', repo, '--files', 'app/[id]/page.ts,app/other/page.ts', '--format', 'json'],
    { cwd: repo }
  );
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const report = parseJsonStdout(result);
  assert.deepEqual(report.changedFiles, ['app/[id]/page.ts', 'app/other/page.ts']);
  assert.deepEqual(report.drifted.map((note) => note.uri), ['kb://projects/orders-api']);
  assert.deepEqual(report.drifted[0].matches, [
    { file: 'app/[id]/page.ts', reason: 'body', pattern: 'app/[id]/page.ts' },
  ]);
});

test('--files with --project does not invoke git', (t) => {
  const tmp = tempDir(t);
  const repo = makeDir(tmp, 'plain-dir');
  const vault = makeDir(tmp, 'vault');
  writeFile(vault, 'registry.yaml', registryYaml());
  writeFile(
    vault,
    'projects/orders-api.md',
    `---
id: projects/orders-api
kind: project
title: Orders API
projects: [orders-api]
---
`
  );

  const stubBin = makeDir(tmp, 'stub-bin');
  const marker = path.join(tmp, 'git-invoked');
  fs.writeFileSync(
    path.join(stubBin, 'git'),
    `#!/usr/bin/env bash\ntouch "${marker}"\nexit 1\n`,
    { mode: 0o755 }
  );

  const result = runCli(
    ['--vault', vault, '--repo', repo, '--project', 'orders-api', '--files', 'README.md', '--format', 'json'],
    {
      cwd: repo,
      env: { PATH: `${stubBin}${path.delimiter}${process.env.PATH}`, GIT_MARKER: marker },
    }
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(parseJsonStdout(result).project, 'orders-api');
  assert.equal(fs.existsSync(marker), false, 'git should not be called when --files and --project are both set');
});

test('action guards text/json output with stop-commands and keeps github warnings unguarded', (t) => {
  const tmp = tempDir(t);
  const actionPath = path.join(tmp, 'action');
  makeDir(actionPath, 'bin');
  fs.writeFileSync(
    path.join(actionPath, 'bin/kb-drift-check.mjs'),
    `console.log('::error::injected-command');\nconsole.log('normal output');\nprocess.exit(process.argv.includes('--strict') ? 1 : 0);\n`
  );

  const actionLines = fs.readFileSync(path.join(PROJECT_ROOT, 'action.yml'), 'utf8').split(/\r?\n/);
  const runIndex = actionLines.findIndex((line) => /^\s{6}run: \|\s*$/.test(line));
  assert.notEqual(runIndex, -1, 'action.yml should contain a run script');
  const scriptLines = [];
  for (let i = runIndex + 1; i < actionLines.length; i++) {
    const line = actionLines[i];
    if (line.trim() === '') {
      scriptLines.push('');
      continue;
    }
    if (!line.startsWith('        ')) break;
    scriptLines.push(line.slice(8));
  }
  const script = scriptLines.join('\n');

  const runAction = (format, strict) =>
    spawnSync('bash', ['-c', script], {
      cwd: tmp,
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_ACTION_PATH: actionPath,
        KB_DRIFT_VAULT: '',
        KB_DRIFT_BASE: '',
        KB_DRIFT_HEAD: '',
        KB_DRIFT_FILES: 'README.md',
        KB_DRIFT_STAGED: 'false',
        KB_DRIFT_STRICT: strict ? 'true' : 'false',
        KB_DRIFT_FORMAT: format,
        KB_DRIFT_REPO: tmp,
        KB_DRIFT_PROJECT: '',
        KB_DRIFT_EVENT_BASE: '',
      },
    });

  for (const format of ['text', 'json']) {
    const result = runAction(format, true);
    assert.equal(result.status, 1, result.stderr);
    const lines = result.stdout.trimEnd().split('\n');
    const stop = lines[0].match(/^::stop-commands::([0-9a-f]{32})$/);
    assert.ok(stop, `expected stop-commands line, got: ${lines[0]}`);
    assert.equal(lines.at(-1), `::${stop[1]}::`);
    assert.ok(lines.includes('::error::injected-command'));
    assert.ok(lines.includes('normal output'));
  }

  const github = runAction('github', false);
  assert.equal(github.status, 0, github.stderr);
  assert.doesNotMatch(github.stdout, /::stop-commands::/);
  assert.match(github.stdout, /::error::injected-command/);
  assert.match(github.stdout, /normal output/);
});

function makeRecordingBin(dir) {
  const bin = path.join(dir, 'record-kb-drift.sh');
  const log = path.join(dir, 'calls.log');
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env bash\nprintf 'CALL\\n' >> "${log}"\nfor arg in "$@"; do printf 'ARG:%s\\n' "$arg" >> "${log}"; done\n`,
    { mode: 0o755 }
  );
  return { bin, log };
}

function runPrePush(repo, localSha, remoteSha, env) {
  const line = `refs/heads/feature ${localSha} refs/heads/feature ${remoteSha}\n`;
  return spawnSync('bash', [path.join(PROJECT_ROOT, 'examples/pre-push')], {
    cwd: repo,
    input: line,
    encoding: 'utf8',
    env: { ...GIT_ENV, KB_VAULT_DIR: '/nonexistent/vault', ...env },
  });
}

test('pre-push new branch without origin default checks all branch commits', (t) => {
  const tmp = tempDir(t);
  const repo = makeDir(tmp, 'repo');
  initRepo(repo);
  writeFile(repo, 'src/events/first.ts', 'export const first = 1;\n');
  commitAll(repo, 'first branch commit');
  writeFile(repo, 'src/events/second.ts', 'export const second = 2;\n');
  const localSha = commitAll(repo, 'second branch commit');

  const { bin, log } = makeRecordingBin(makeDir(tmp, 'bin'));
  const result = runPrePush(repo, localSha, '0000000000000000000000000000000000000000', {
    KB_DRIFT_CHECK_BIN: bin,
  });
  assert.equal(result.status, 0, result.stderr);

  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /^ARG:--files$/m);
  assert.match(calls, /src\/events\/first\.ts/);
  assert.match(calls, /src\/events\/second\.ts/);
});

test('pre-push force-push checks files from both sides of the rewrite', (t) => {
  const tmp = tempDir(t);
  const repo = makeDir(tmp, 'repo');
  initRepo(repo);
  writeFile(repo, 'README.md', '# Root\n');
  const base = commitAll(repo, 'initial');

  writeFile(repo, 'src/events/remote-only.ts', 'export const remoteOnly = true;\n');
  const remoteSha = commitAll(repo, 'remote change');

  git(repo, ['reset', '--hard', '-q', base]);
  writeFile(repo, 'src/events/local-only.ts', 'export const localOnly = true;\n');
  const localSha = commitAll(repo, 'rewritten local change');

  const { bin, log } = makeRecordingBin(makeDir(tmp, 'bin'));
  const result = runPrePush(repo, localSha, remoteSha, { KB_DRIFT_CHECK_BIN: bin });
  assert.equal(result.status, 0, result.stderr);

  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /^ARG:--files$/m);
  assert.match(calls, /src\/events\/remote-only\.ts/);
  assert.match(calls, /src\/events\/local-only\.ts/);
});
