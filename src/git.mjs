import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CliError } from './errors.mjs';
import { normalizeFilePath } from './glob.mjs';
import { expandHome, safeRealpath, toPosix } from './paths.mjs';

export const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function runGit(repoDir, args, { allowFailure = false } = {}) {
  const result = spawnSync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  });

  if (result.error) {
    const message =
      result.error.code === 'ENOENT'
        ? 'git is not installed or not available on PATH'
        : `cannot run git: ${result.error.message}`;
    if (allowFailure) return { ok: false, stdout: '', stderr: message };
    throw new CliError(message);
  }

  if (result.status !== 0) {
    const stderr = (result.stderr || '').trim();
    if (allowFailure) return { ok: false, stdout: result.stdout || '', stderr };
    throw new CliError(stderr || `git ${args.join(' ')} failed with exit code ${result.status}`);
  }

  return { ok: true, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function gitOptional(repoDir, args) {
  const result = runGit(repoDir, args, { allowFailure: true });
  return result.ok ? result.stdout.trim() : null;
}

export function getRepoInfo(repoInput, { useGit = true } = {}) {
  const input = path.resolve(expandHome(repoInput || process.cwd()));

  let stat;
  try {
    stat = fs.statSync(input);
  } catch {
    throw new CliError(`repository directory not found: ${input}`);
  }
  if (!stat.isDirectory()) {
    throw new CliError(`repository path is not a directory: ${input}`);
  }

  const topLevel = useGit ? gitOptional(input, ['rev-parse', '--show-toplevel']) : null;
  const root = topLevel ? path.resolve(topLevel) : null;
  const remote = root ? gitOptional(root, ['remote', 'get-url', 'origin']) || '' : '';
  const baseDir = root || input;

  return {
    input,
    root,
    remote,
    realRoot: safeRealpath(baseDir),
    inputReal: safeRealpath(input),
    basename: path.basename(baseDir),
  };
}

function parseNullList(output) {
  const files = [];
  const seen = new Set();
  for (const entry of String(output || '').split('\0')) {
    const file = normalizeFilePath(entry);
    if (file && !seen.has(file)) {
      seen.add(file);
      files.push(file);
    }
  }
  return files;
}

function requireRoot(repo) {
  if (!repo.root) {
    throw new CliError(`not a git repository: ${repo.input}`);
  }
  return repo.root;
}

export function assertRef(ref, flag) {
  if (!ref || typeof ref !== 'string') throw new CliError(`${flag} requires a git ref`);
  if (ref.startsWith('-')) throw new CliError(`${flag} must not start with "-": ${ref}`);
  if (ref.includes('..') || /[\s\x00-\x1f]/.test(ref)) {
    throw new CliError(`${flag} must be a single git ref without whitespace or "..": ${ref}`);
  }
}

function relativizeAbsolute(value, repo) {
  const bases = [repo.root, repo.input].filter(Boolean);
  for (const base of bases) {
    for (const [basePath, targetPath] of [
      [base, value],
      [safeRealpath(base), safeRealpath(value)],
    ]) {
      const rel = path.relative(basePath, targetPath);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        return toPosix(rel);
      }
    }
  }
  return value.replace(/^\/+/, '');
}

export function collectExplicitFiles(values, repo) {
  const files = [];
  const seen = new Set();
  for (const raw of values) {
    let value = toPosix(String(raw ?? '').trim());
    if (!value) continue;
    if (path.isAbsolute(value)) value = relativizeAbsolute(value, repo);
    const file = normalizeFilePath(value);
    if (file && !seen.has(file)) {
      seen.add(file);
      files.push(file);
    }
  }
  return files;
}

export function collectStagedFiles(repo) {
  const root = requireRoot(repo);
  // Disable rename detection so both the removed old path and the new path
  // are reported; either one may be watched by a note.
  const result = runGit(root, ['diff', '--cached', '--name-only', '-z', '--no-renames', '--']);
  return parseNullList(result.stdout);
}

export function collectRangeFiles(repo, base, head) {
  const root = requireRoot(repo);
  assertRef(base, '--base');
  assertRef(head, '--head');

  const range = `${base}...${head}`;
  const first = runGit(root, ['diff', '--name-only', '-z', '--no-renames', range, '--'], { allowFailure: true });
  if (first.ok) return parseNullList(first.stdout);

  // Three-dot diff needs a merge base. Unrelated histories and the empty-tree
  // base used for a root commit fall back to a direct two-tree diff.
  const second = runGit(root, ['diff', '--name-only', '-z', '--no-renames', base, head, '--'], { allowFailure: true });
  if (second.ok) return parseNullList(second.stdout);

  const detail = first.stderr || second.stderr || 'unknown git error';
  throw new CliError(`cannot read changed files for ${range}: ${detail}`);
}

export function hasCommit(repo, ref) {
  if (!repo.root) return false;
  const out = gitOptional(repo.root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return Boolean(out);
}

export function resolveDefaultBase(repo) {
  if (!repo.root) return 'HEAD~1';
  if (hasCommit(repo, 'HEAD~1')) return 'HEAD~1';
  if (hasCommit(repo, 'HEAD')) return EMPTY_TREE_HASH;
  return 'HEAD~1';
}
