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
  const findings = new Map();
  for (const [source, { mode, oid }] of entries) {
    if (!/^(AGENTS|CLAUDE)\.md$/.test(path.basename(source))) continue;
    const add = (line, target, status, reason) => {
      const finding_id = id([project, source, 'instruction-path', target]);
      if (!findings.has(finding_id)) findings.set(finding_id, {
        finding_id, project, rule: 'instruction-path', source: { path: source, line },
        evidence: { path: target, reason }, status,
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
          add(index + 1, target, 'invalid', 'missing');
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
    previous = snapshot(root, base, project);
  } catch {
    return { schema: 'finding/v1', project, base, head, run_id: id([project, options.base, head, 1]),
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
  const blocking = findings.some(f => f.status === 'invalid' && f.change === 'new');
  return { schema: 'finding/v1', project, base, head, run_id: id([project, base, head, 1]),
    status: 'compared', findings, exitCode: options.strict && blocking ? 1 : 0 };
}

