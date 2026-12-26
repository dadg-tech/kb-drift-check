import {evaluatePolicy} from './policy.mjs';
import { inspectNpm, packageIndex } from './npm.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path/posix';

function id(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function git(root, ...args) {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024,
  });
}

function snapshot(root, revision, project) {
  const entries = new Map();
  const files = git(root, 'ls-tree', '-r', '-t', '-z', revision);
  for (const item of files.split('\0')) {
    if (!item) continue;
    const tab = item.indexOf('\t');
    const [mode, , oid] = item.slice(0, tab).split(' ');
    entries.set(item.slice(tab + 1), { mode, oid });
  }
  const ignoreFiles = new Map();
  function ignoredDirectory(target) {
    const parts=target.split('/');
    for(let i=0;i<parts.length;i++) {
      const file=[...parts.slice(0,i),'.gitignore'].join('/');
      const entry=entries.get(file);
      if(!entry?.mode.startsWith('100')) continue;
      if(!ignoreFiles.has(file)) ignoreFiles.set(file,git(root,'cat-file','blob',entry.oid).split(/\r?\n/));
      const rules=ignoreFiles.get(file);
      if(rules.some(line=>line.startsWith('!'))) continue;
      const relative=parts.slice(i).join('/')+'/';
      if(rules.includes('/'+relative) || rules.includes(relative)) return true;
    }
    return false;
  }
  let packages;
  const findings = new Map();
  for (const [source, { mode, oid }] of entries) {
    if (!/^(AGENTS|CLAUDE)\.md$/.test(path.basename(source))) continue;
    const add = (line, target, status, reason, script) => {
      const rule = script === undefined ? 'instruction-path' : 'npm-script';
      const finding_id = id(script === undefined ? [project, source, rule, target] : [project, source, rule, target, script]);
      if (!findings.has(finding_id)) findings.set(finding_id, {
        finding_id, claim_id: finding_id, project, rule, source: { path: source, line },
        evidence: { path: target, reason, script }, status,
      });
    };
    if (mode !== '100644' && mode !== '100755') {
      add(1, source, 'unknown', 'indirect_source');
      continue;
    }
    const lines = git(root, 'cat-file', 'blob', oid).split(/\r?\n/);
    let fence = null;
    for (const [index, line] of lines.entries()) {
      const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (marker) {
        if (!fence) fence = marker[1];
        else if (marker[1].startsWith(fence)) fence = null;
        continue;
      }
      const commands = fence ? [line.trim().replace(/^\$\s+/, '')]
        : [...line.matchAll(/`([^`]+)`/g)].map(m => m[1]);
      if (!fence && !line.includes('`')) commands.push(line.trim().replace(/^[-*]\s+/, ''));
      for (const command of commands) {
        if (!/\bnpm\s/.test(command)) continue;
        packages ??= packageIndex(entries, oid => git(root, 'cat-file', 'blob', oid));
        const result = inspectNpm(command, source, packages);
        if (result) add(index + 1, result.path ?? source, result.status, result.reason, result.script);
      }
      if (fence) continue;
      for (const match of line.matchAll(/\[[^\]]*\]\(([^)]+)\)|`([^`]+)`/g)) {
        const ref = (match[1] ?? match[2]).split('#')[0].trim();
        if (!ref || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(ref)) continue;
        if (match[2] && (!/(?:\/|\.[\w-]+$)/.test(ref) || /\s/.test(ref))) continue;
        if (match[2] && /^(?:\d+\.)+\d+$/.test(ref)) continue;
        if (/^[/~]|[$*?{}<>%\\\[\]]|\s/.test(ref)) {
          add(index + 1, ref, 'unknown', 'non_literal');
          continue;
        }
        const target = path.join(path.dirname(source), ref).replace(/\/$/, '');
        const parts = target.split('/');
        const indirect = parts.some((_, i) =>
          ['120000', '160000'].includes(entries.get(parts.slice(0, i + 1).join('/'))?.mode));
        if (target === '..' || target.startsWith('../') || indirect) {
          add(index + 1, target, 'unknown', 'outside_or_indirect');
        } else if (target === '.' || entries.has(target)) {
          add(index + 1, target, 'valid', 'present');
        } else if (target !== ref && entries.has(ref)) {
          add(index + 1, target, 'candidate', 'possible_root_reference');
        } else {
          if (ignoredDirectory(target)) add(index + 1, target, 'candidate', 'ignored_directory');
          else add(index + 1, target, 'invalid', 'missing');
        }
      }
    }
  }
  return findings;
}

export function instructionReport(root, options) {
  const project = options.project || path.basename(root);
  const resolve = ref => git(root, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
  const head = resolve(options.head ?? 'HEAD');
  const current = snapshot(root, head, project);
  let base = null;
  let previous;
  try {
    base = resolve(options.base ?? head + '^');
    if (options.mergeBase) base = git(root, 'merge-base', base, head).trim();
    previous = snapshot(root, base, project);
  } catch {
    return { schema: 'finding/v1', project, base, head, run_id: id([project, options.base, head, 2]),
      status: 'unknown', reason: base ? 'base_unreadable' : 'base_unavailable', findings: [], exitCode: 2 };
  }
  const findings = [];
  for (const [key, finding] of current) {
    const prior = previous.get(key);
    const change = prior?.status === finding.status ? 'unchanged'
      : prior?.status === 'invalid' && finding.status === 'valid' ? 'resolved' : 'new';
    findings.push({ ...finding, change });
  }
  for (const [key, finding] of previous) {
    if (!current.has(key) && finding.status === 'invalid') findings.push({ ...finding, change: 'removed' });
  }
  let exceptions = [];
  const file = '.kb-drift-exceptions.json';
  if (git(root,'ls-tree',base,'--',file).trim()) {
    const raw = git(root,'show',base + ':' + file);
    if (raw.length > 65536) throw new Error('Exception file too large');
    exceptions = JSON.parse(raw);
    if (!Array.isArray(exceptions)) throw new Error('Expected an exception list');
  }
  const today = new Date().toISOString().slice(0,10);
  const counts = {new:0, existing:0, suppressed:0, unknown:0};
  for (const f of findings) {
    if (f.status === 'unknown') counts.unknown++;
    if (f.status !== 'invalid' || f.change === 'removed') continue;
    const match = exceptions.find(e => e?.rule === f.rule && e.scope === f.finding_id &&
      [e.reason,e.owner,e.expires].every(v => typeof v === 'string' && v.trim()) &&
      /^\d{4}-\d\d-\d\d$/.test(e.expires) && e.expires >= today &&
      Number.isFinite(Date.parse(e.expires)) && new Date(e.expires).toISOString().startsWith(e.expires));
    if (match) f.suppressed = true;
    counts[match ? 'suppressed' : f.change === 'new' ? 'new' : 'existing']++;
  }
  const policy = evaluatePolicy(findings,options.policy);
  const blocking = counts.new > 0;
  return { schema: 'finding/v1', project, base, head, run_id: id([project, base, head, 2]),
    status: 'compared', policy, counts, suppressed: findings.filter(f => f.suppressed), findings: options.newOnly ? findings.filter(f => !f.suppressed && f.change === 'new' && f.status === 'invalid') : findings, exitCode: (options.strict && blocking) || policy.blocked ? 1 : 0 };
}
