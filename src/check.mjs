import { matchGlob, normalizeFilePath } from './glob.mjs';
import { validateRule } from './path-v1.mjs';
import { CliError } from './errors.mjs';
import { selectPatternsForNote } from './vault.mjs';

function noteBelongsToProject(note, repoSlug) {
  if (!repoSlug) return false;
  const wanted = repoSlug.toLowerCase();
  return (note.projects || []).some((slug) => String(slug).toLowerCase() === wanted);
}

function isBracketedRouteParam(segment) {
  return segment.length >= 2 && segment.startsWith('[') && segment.endsWith(']');
}

/**
 * Body references are mostly literal file paths (`app/[id]/page.ts`), with
 * occasional globs (`src/events/**`). Match literals by exact normalized path
 * first so bracketed route segments are not misinterpreted as character classes.
 */
function matchBodyRef(file, ref) {
  const pattern = String(ref ?? '');
  if (!pattern) return false;

  const normalizedRef = normalizeFilePath(pattern);
  if (file === normalizedRef) return true;

  const hasWildcard = /[*?{}]/.test(pattern);
  const hasBracket = /[[\]]/.test(pattern);
  if (!hasWildcard) {
    if (!hasBracket) return false;
    if (pattern.split('/').some(isBracketedRouteParam)) return false;
  }

  return matchGlob(file, pattern);
}

/**
 * Match changed files against every vault note.
 *
 * Rules, per note:
 * 1. Frontmatter glob fields are scoped to the current project when written
 *    as a `{ projectSlug: [globs...] }` map.
 * 2. File paths referenced in the note body always add matches.
 * 3. A note for the current project with no selected frontmatter globs is
 *    project-wide: every changed file in this repository drifts it.
 *    As soon as globs are defined, only those globs (and body references)
 *    apply, so unrelated files in the same repository do not warn.
 */
export function checkDrift({ notes, changedFiles, repoSlug, pathRules = process.env.KB_PATH_RULES ?? 'legacy' }) {
  if (!['legacy', 'v1'].includes(pathRules)) throw new CliError('unsupported_version');
  const files = [];
  const seenFiles = new Set();
  for (const raw of changedFiles) {
    const file = normalizeFilePath(raw);
    if (file && !seenFiles.has(file)) {
      seenFiles.add(file);
      files.push(file);
    }
  }

  const drifted = [];

  for (const note of notes) {
    const patterns = selectPatternsForNote(note, repoSlug);
    if (pathRules === 'v1') {
      for (const pattern of patterns) {
        const error = validateRule(pattern);
        if (error) throw new CliError(error + ' in ' + note.uri);
      }
    }
    const bodyRefs = note.bodyRefs || [];
    const projectWide = noteBelongsToProject(note, repoSlug);
    const matches = [];
    const seenMatches = new Set();

    const addMatch = (file, reason, pattern) => {
      const key = `${file}\0${reason}\0${pattern}`;
      if (seenMatches.has(key)) return;
      seenMatches.add(key);
      matches.push({ file, reason, pattern: pattern ?? null });
    };

    if (patterns.length === 0 && projectWide) {
      for (const file of files) addMatch(file, 'project', repoSlug);
    } else {
      for (const file of files) {
        for (const pattern of patterns) {
          if (matchGlob(file, pattern)) addMatch(file, 'glob', pattern);
        }
        for (const pattern of bodyRefs) {
          if (matchBodyRef(file, pattern)) addMatch(file, 'body', pattern);
        }
      }
    }

    if (matches.length === 0) continue;

    drifted.push({
      uri: note.uri,
      id: note.id,
      title: note.title,
      kind: note.kind,
      status: note.status,
      path: note.relPath,
      projects: note.projects,
      matches,
    });
  }

  return {
    changedFiles: files,
    notesScanned: notes.length,
    drifted,
  };
}
