import path from 'node:path';
import { expandHome, normalizeRemoteUrl, safeRealpath } from './paths.mjs';

function projectSlugFromNote(note) {
  if (note.kind !== 'project') return '';
  const id = String(note.id || '');
  if (!id.startsWith('projects/')) return '';
  const rest = id.slice('projects/'.length);
  return rest.split('/')[0] || '';
}

/**
 * Identify which local-kb project a repository belongs to.
 * Order: explicit override, registry root_path, git remote, directory basename.
 */
export function resolveProjectSlug({ repo, vault, override = '' }) {
  if (override && override.trim()) return override.trim();

  const projects = vault.projects || [];
  const repoPaths = new Set([repo.realRoot, repo.inputReal].filter(Boolean));

  for (const project of projects) {
    if (!project.rootPath) continue;
    const rootReal = safeRealpath(path.resolve(expandHome(project.rootPath)));
    if (repoPaths.has(rootReal)) return project.slug;
  }

  const repoRemote = normalizeRemoteUrl(repo.remote);
  if (repoRemote) {
    for (const project of projects) {
      const projectRemote = normalizeRemoteUrl(project.remote);
      if (projectRemote && projectRemote === repoRemote) return project.slug;
    }
  }

  const basename = String(repo.basename || '').toLowerCase();
  if (!basename) return null;

  const candidates = [];
  const seen = new Set();
  const add = (slug) => {
    const value = String(slug || '').trim();
    const key = value.toLowerCase();
    if (value && !seen.has(key)) {
      seen.add(key);
      candidates.push(value);
    }
  };

  for (const project of projects) add(project.slug);
  for (const note of vault.notes || []) {
    for (const slug of note.projects || []) add(slug);
    add(projectSlugFromNote(note));
  }

  return candidates.find((slug) => slug.toLowerCase() === basename) || null;
}
