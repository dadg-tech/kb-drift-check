function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function groupMatches(matches) {
  const grouped = new Map();
  for (const match of matches) {
    if (!grouped.has(match.file)) grouped.set(match.file, []);
    grouped.get(match.file).push(match);
  }
  return grouped;
}

export function formatText(report) {
  const changed = report.changedFiles.length;
  const scanned = report.notesScanned;
  const drifted = report.drifted;
  const summary = `${plural(changed, 'changed file')}, ${plural(scanned, 'note')} scanned`;

  if (drifted.length === 0) {
    return `kb-drift-check: clean - no drift (${summary})\n`;
  }

  const lines = [];
  lines.push(`kb-drift-check: ${plural(drifted.length, 'note')} may be stale (${summary})`);
  lines.push('');

  const perNoteLimit = 20;
  for (const note of drifted) {
    const label = note.title && note.title !== note.uri ? `${note.uri} - ${note.title}` : note.uri;
    lines.push(label);
    if (note.path) lines.push(`  note: ${note.path}`);

    const grouped = groupMatches(note.matches);
    const entries = [...grouped.entries()];
    for (const [file, matches] of entries.slice(0, perNoteLimit)) {
      lines.push(`  ${file}`);
      for (const match of matches) {
        if (match.reason === 'glob') lines.push(`    - glob: ${match.pattern}`);
        else if (match.reason === 'body') lines.push(`    - body: ${match.pattern}`);
        else lines.push(`    - project: ${match.pattern}`);
      }
    }
    if (entries.length > perNoteLimit) {
      lines.push(`  ... and ${entries.length - perNoteLimit} more matched file(s)`);
    }
    lines.push('');
  }

  lines.push('Review these notes and update the stale ones (for example: kb capture --update).');
  return `${lines.join('\n')}\n`;
}

export function formatJson(report) {
  const payload = {
    ok: report.drifted.length === 0,
    drift: report.drifted.length > 0,
    strict: Boolean(report.strict),
    exitCode: report.exitCode,
    mode: report.mode,
    vault: report.vault,
    repo: report.repo,
    project: report.project ?? null,
    range: report.range ?? null,
    summary: {
      changedFiles: report.changedFiles.length,
      notesScanned: report.notesScanned,
      driftedNotes: report.drifted.length,
    },
    changedFiles: report.changedFiles,
    drifted: report.drifted,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function escapeGithubData(value) {
  return String(value ?? '')
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

export function escapeGithubProperty(value) {
  return escapeGithubData(value).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

export function formatGithub(report) {
  if (report.drifted.length === 0) return '';

  const lines = [];
  const fileLimit = 5;

  for (const note of report.drifted) {
    const grouped = groupMatches(note.matches);
    const files = [...grouped.keys()];
    const details = files.slice(0, fileLimit).map((file) => {
      const first = grouped.get(file)[0];
      if (first.reason === 'project') return `${file} (project ${first.pattern})`;
      return `${file} (${first.reason}: ${first.pattern})`;
    });
    const extra = files.length > fileLimit ? `; +${files.length - fileLimit} more file(s)` : '';
    const data = `${note.uri} may be stale: ${plural(files.length, 'changed file')} matched (${details.join('; ')}${extra}). Review the note.`;
    const title = `kb-drift-check: ${note.uri} may be stale`;
    lines.push(
      `::warning file=${escapeGithubProperty(note.path || note.uri)},title=${escapeGithubProperty(title)}::${escapeGithubData(data)}`
    );
  }

  return `${lines.join('\n')}\n`;
}

export function formatReport(report, format) {
  if (format === 'json') return formatJson(report);
  if (format === 'github') return formatGithub(report);
  return formatText(report);
}

export function formatError(message, format = 'text', hint = '') {
  const suffix = hint ? ` ${hint}` : '';
  if (format === 'json') {
    return `${JSON.stringify({ ok: false, error: message, hint: hint || undefined, exitCode: 2 }, null, 2)}\n`;
  }
  if (format === 'github') {
    const data = suffix ? `${message}${suffix}` : message;
    return `::error title=kb-drift-check::${escapeGithubData(data)}\n`;
  }
  return `kb-drift-check: ${message}${suffix ? `\n${hint}` : ''}\n`;
}
