import path from 'node:path/posix';
import { matchGlob, validateRule } from './path-v1.mjs';

export function packageIndex(entries, read) {
  const manifests = new Map();
  manifests.directories = new Set(['.']);
  manifests.serverFiles = new Set();
  for (const [file, entry] of entries) {
    if (entry.mode === '040000') manifests.directories.add(file);
    if (path.basename(file) === 'server.js' && entry.mode.startsWith('100')) manifests.serverFiles.add(path.dirname(file));
    if (path.basename(file) !== 'package.json' || file.split('/').includes('node_modules')) continue;
    let data = null;
    if (entry.mode.startsWith('100')) {
      const raw = read(entry.oid);
      try { data = JSON.parse(raw); } catch { data = null; }
    }
    manifests.set(path.dirname(file), data);
  }
  return manifests;
}

function nearest(index, dir) {
  for (;;) {
    if (index.has(dir)) return dir;
    if (dir === '.') return null;
    dir = path.dirname(dir);
  }
}

function workspaceDir(index, dir, name) {
  while (dir) {
    const workspaces = index.get(dir)?.workspaces;
    const rules = workspaces?.packages ?? workspaces;
    if (Array.isArray(rules)) {
      if (rules.some(rule => typeof rule !== 'string' || validateRule(rule))) return null;
      const matches = [];
      for (const [candidate, data] of index) {
        const relative = path.relative(dir, candidate);
        if (!relative || relative.startsWith('../')) continue;
        if (data?.name !== name && relative !== name.replace(/^\.\//, '')) continue;
        if (rules.some(rule => matchGlob('root/' + relative, 'root/' + rule.replace(/^\.\//, '')))) matches.push(candidate);
      }
      return matches.length === 1 ? matches[0] : null;
    }
    dir = dir === '.' ? null : nearest(index, path.dirname(dir));
  }
  return null;
}

export function inspectNpm(command, source, index) {
  const words = command.trim().split(/\s+/);
  let dir = path.dirname(source);
  if (words[0] === 'cd' && words[2] === '&&') {
    dir = path.join(dir, words[1]).replace(/\/$/, '');
    if (dir === '..' || dir.startsWith('../') || !/^[\w./-]+$/.test(words[1]) || words[1].startsWith('/')) dir = null;
    if (!index.has(dir) && !index.directories?.has(dir)) dir = null;
    words.splice(0, 3);
  }
  if (words.shift() !== 'npm') return null;
  const args = words.includes('--') ? words.slice(0, words.indexOf('--')) : words;
  const scope = args.findIndex(w => /^(?:--workspace|-w)(?:=|$)/.test(w));
  let workspace;
  if (scope >= 0) {
    const [flag, value] = args[scope].split('=');
    if (args[scope].split('=').length > 2) return { status:'unknown', reason:'ambiguous_npm', script:'' };
    workspace = value ?? args[scope + 1];
    args.splice(scope, args[scope] === flag ? 2 : 1);
  }
  if (args[0] !== 'run' && args[0] !== 'run-script') return null;
  const script = args[1];
  const unknown = { status: 'unknown', reason: 'ambiguous_npm', script: script ?? '' };
  if (!dir || !script || script.startsWith('-') || !/^[\w.:-]+$/.test(script) || args.length !== 2) return unknown;
  dir = nearest(index, dir);
  if (scope >= 0) {
    if (!workspace || !/^[\w@./-]+$/.test(workspace)) return unknown;
    dir = workspaceDir(index, dir, workspace);
  }
  const manifest = index.get(dir);
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return unknown;
  const scripts = manifest.scripts ?? {};
  if (typeof scripts !== 'object' || Array.isArray(scripts)) return unknown;
  const present = Object.hasOwn(scripts, script) ? typeof scripts[script] === 'string'
    : script === 'env' || (script === 'start' && index.serverFiles?.has(dir));
  return { script, path: path.join(dir, 'package.json'), status: present ? 'valid' : 'invalid',
    reason: present ? 'script_present' : 'script_missing' };
}

export function doctorScripts(report) {
  if (report.tool !== 'agents-doctor' || report.schemaVersion !== '1.0.0') throw new Error('Unsupported doctor report');
  return report.findings.filter(f => f.ruleId === 'commands.mentioned_command_missing' && f.details?.scriptName)
    .map(f => ({ source: { path: f.file, line: f.line }, script: f.details.scriptName,
      status: f.details.reason === 'scope_ambiguous' ? 'unknown' : 'invalid' }));
}
