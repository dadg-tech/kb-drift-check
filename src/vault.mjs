import fs from 'node:fs';
import path from 'node:path';
import { CliError } from './errors.mjs';
import { expandHome, toPosix } from './paths.mjs';
import { parseFrontmatter, parseYaml } from './yaml.mjs';

export const PATTERN_FIELDS = [
  'watched_paths',
  'watch_paths',
  'watched',
  'paths',
  'watch',
  'watches',
  'files',
  'globs',
  'glob',
  'file_globs',
];

const KIND_BY_DIR = {
  projects: 'project',
  contracts: 'contract',
  adr: 'adr',
  gotchas: 'gotcha',
};

function unique(values) {
  const seen = new Set();
  const result = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result;
}

function splitCommaOutsideBraces(text) {
  const parts = [];
  let current = '';
  let braceDepth = 0;
  let bracketDepth = 0;
  for (const ch of text) {
    if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    if (ch === ',' && braceDepth === 0 && bracketDepth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

function splitList(value, { splitWhitespace = false } = {}) {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    return value.flatMap((item) => splitList(item, { splitWhitespace }));
  }
  if (typeof value !== 'string' && typeof value !== 'number') return [];
  const text = String(value).trim();
  if (!text) return [];

  // Commas inside glob braces ("src/*.{ts,js}") are part of the pattern.
  let parts = text.split(/\r?\n/).flatMap((line) => splitCommaOutsideBraces(line));
  if (splitWhitespace) parts = parts.flatMap((part) => part.split(/\s+/));
  return parts.map((part) => part.trim()).filter(Boolean);
}

function normalizeProjects(value) {
  const seen = new Set();
  const projects = [];
  for (const raw of splitList(value, { splitWhitespace: true })) {
    const slug = raw.replace(/^kb:\/\/projects\//i, '').replace(/^projects\//i, '').trim();
    const key = slug.toLowerCase();
    if (slug && !seen.has(key)) {
      seen.add(key);
      projects.push(slug);
    }
  }
  return projects;
}

/**
 * Resolve one frontmatter pattern field for the repository being checked.
 * A map is read as `{ projectSlug: [globs...] }` (local-kb `watched_paths`).
 * When the repository is not mapped to a project, all map entries are used.
 */
function resolvePatternValue(raw, repoSlug) {
  if (raw === null || raw === undefined) return [];
  if (Array.isArray(raw) || typeof raw === 'string' || typeof raw === 'number') {
    return splitList(raw);
  }
  if (typeof raw !== 'object') return [];

  const entries = Object.entries(raw).filter(([, value]) => value !== null && value !== undefined);
  if (entries.length === 0) return [];

  if (repoSlug) {
    const wanted = repoSlug.toLowerCase();
    const match = entries.find(([key]) => key.toLowerCase() === wanted);
    if (match) return splitList(match[1]);
    const fallback = entries.find(([key]) => key === '*' || key.toLowerCase() === 'default');
    return fallback ? splitList(fallback[1]) : [];
  }

  return unique(entries.flatMap(([, value]) => splitList(value)));
}

export function selectPatternsForNote(note, repoSlug) {
  const fm = note.frontmatter || {};
  const patterns = [];
  for (const field of PATTERN_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(fm, field)) continue;
    patterns.push(...resolvePatternValue(fm[field], repoSlug));
  }
  return unique(patterns);
}

const FILE_EXTENSIONS = new Set(
  `md markdown mdx txt rst json jsonc json5 yaml yml toml ini cfg conf env properties lock
   xml csv tsv html htm css scss sass less vue svelte astro js mjs cjs jsx ts mts cts tsx
   py pyi rb go rs java kt kts scala c h cc cpp cxx hpp cs fs php swift dart lua r sh bash
   zsh fish ps1 sql graphql gql proto prisma tf tfvars hcl gradle groovy mk cmake nix ex exs
   erl hrl clj cljs edn zig nim v sv lockb`
    .split(/\s+/)
    .filter(Boolean)
);

const KNOWN_BARE_FILES = new Set([
  'dockerfile',
  'containerfile',
  'makefile',
  'gnumakefile',
  'procfile',
  'vagrantfile',
  'gemfile',
  'rakefile',
  'justfile',
  'caddyfile',
  'jenkinsfile',
  'brewfile',
  'podfile',
  'fastfile',
  'license',
  'licence',
  'notice',
  'authors',
  'codeowners',
]);

function hasFileLikeBasename(base) {
  const lower = base.toLowerCase();
  if (!lower) return false;
  if (KNOWN_BARE_FILES.has(lower)) return true;
  if (/^(dockerfile|containerfile|makefile)\./.test(lower)) return true;
  if (/^\.[a-z0-9][a-z0-9._-]*$/.test(lower)) return true;
  const dot = lower.lastIndexOf('.');
  return dot > 0 && FILE_EXTENSIONS.has(lower.slice(dot + 1));
}

function cleanToken(raw) {
  let token = String(raw).trim().replace(/\\/g, '/');
  token = token.replace(/^[("'`]+/, '').replace(/[)"'`,;:]+$/, '');
  while (token.endsWith('.') && token !== '.' && token !== '..') {
    token = token.slice(0, -1);
  }
  return token;
}

function refFromToken(raw, { allowBare }) {
  let token = cleanToken(raw);
  if (!token || token.length > 240) return null;
  if (/\s/.test(token)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token)) return null;
  if (token.startsWith('//') || token.startsWith('#') || token.startsWith('-') || token.startsWith('@')) return null;
  if (!/^[A-Za-z0-9_.@*?[\]{},~+/-]+$/.test(token)) return null;
  if (token === '.' || token === '..' || token.startsWith('../')) return null;

  token = token.replace(/^\.\/+/, '').replace(/^\/+/, '');
  if (!token || token.startsWith('../')) return null;

  const trailingSlash = token.endsWith('/');
  const hasSlash = token.includes('/');
  const hasGlob = /[*?[\]{}]/.test(token);
  const base = token.replace(/\/+$/, '').split('/').pop() || '';

  if (!hasSlash) {
    // Bare names are only trusted inside inline code spans: prose is full of
    // words like "e.g." and "v1.2" that are not file references.
    if (!allowBare) return null;
    if (hasGlob) return null;
    return hasFileLikeBasename(base) ? token : null;
  }

  if (!allowBare && !hasGlob && !trailingSlash && !hasFileLikeBasename(base)) {
    return null;
  }

  if (trailingSlash) return `${token.replace(/\/+$/, '')}/**`;
  return token;
}

/**
 * Extract file paths and glob patterns referenced in note prose.
 * Fenced code blocks are ignored. Inline code spans are trusted more broadly
 * than plain prose so pointers like `package.json` and `.env.example` work.
 */
export function extractBodyRefs(body) {
  const text = String(body ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!text.trim()) return [];

  const proseLines = [];
  let fence = null;
  for (const line of text.split('\n')) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker) {
      const token = marker[1];
      if (!fence) {
        fence = { char: token[0], length: token.length };
        continue;
      }
      if (token[0] === fence.char && token.length >= fence.length) {
        fence = null;
        continue;
      }
    }
    if (!fence) proseLines.push(line);
  }

  const prose = proseLines.join('\n');
  const refs = [];
  const seen = new Set();
  const add = (raw, options) => {
    const ref = refFromToken(raw, options);
    if (ref && !seen.has(ref)) {
      seen.add(ref);
      refs.push(ref);
    }
  };

  const codeRe = /`([^`\n]+)`/g;
  let match;
  while ((match = codeRe.exec(prose)) !== null) {
    for (const token of match[1].trim().split(/\s+/)) add(token, { allowBare: true });
  }

  const plain = prose.replace(/`[^`\n]*`/g, ' ');
  const plainRe = /(?:\.{1,2}\/)?[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@*?[\]{},~-]+)+\/?/g;
  while ((match = plainRe.exec(plain)) !== null) {
    add(match[0], { allowBare: false });
  }

  return refs;
}

function normalizeId(value, relPath) {
  const fallback = relPath.replace(/\.md$/i, '');
  const raw = value === null || value === undefined ? '' : String(value).trim();
  const id = (raw || fallback).replace(/^kb:\/\//i, '').replace(/^\/+/, '');
  return id || path.posix.basename(fallback) || 'note';
}

function firstHeading(body) {
  const match = String(body ?? '').match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : '';
}

function loadRegistryProjects(registryPath) {
  if (!fs.existsSync(registryPath)) return [];
  let raw;
  try {
    raw = fs.readFileSync(registryPath, 'utf8');
  } catch (error) {
    throw new CliError(`cannot read registry.yaml: ${error.message}`);
  }
  const parsed = parseYaml(raw) || {};
  const list = Array.isArray(parsed.projects) ? parsed.projects : [];
  return list
    .filter((project) => project && typeof project === 'object' && project.slug)
    .map((project) => ({
      slug: String(project.slug).trim(),
      name: String(project.name || project.slug).trim(),
      rootPath: project.root_path ? String(project.root_path).trim() : '',
      remote: project.remote ? String(project.remote).trim() : '',
    }))
    .filter((project) => project.slug);
}

function walkMarkdownFiles(dir) {
  const files = [];
  const visit = (current) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (error) {
      throw new CliError(`cannot read vault directory ${current}: ${error.message}`);
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        visit(path.join(current, entry.name));
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        files.push(path.join(current, entry.name));
      }
    }
  };
  visit(dir);
  return files.sort();
}

function parseNote(absPath, relPath) {
  let raw;
  try {
    raw = fs.readFileSync(absPath, 'utf8');
  } catch (error) {
    throw new CliError(`cannot read note ${relPath}: ${error.message}`);
  }
  const { data: fm, body, hasFrontmatter } = parseFrontmatter(raw);
  const topDir = relPath.split('/')[0];
  const id = normalizeId(fm.id, relPath);
  const kind = fm.kind ? String(fm.kind).trim().toLowerCase() : KIND_BY_DIR[topDir] || 'note';
  const title = (fm.title !== null && fm.title !== undefined && String(fm.title).trim()) || firstHeading(body) || path.posix.basename(id);

  return {
    id,
    uri: `kb://${id}`,
    relPath,
    absPath,
    kind,
    title: String(title),
    projects: normalizeProjects(fm.projects),
    status: fm.status !== null && fm.status !== undefined && String(fm.status).trim() ? String(fm.status).trim() : 'active',
    body,
    bodyRefs: extractBodyRefs(body),
    frontmatter: fm,
    hasFrontmatter,
  };
}

export function loadVault(vaultInput) {
  if (!vaultInput || typeof vaultInput !== 'string' || !vaultInput.trim()) {
    throw new CliError('no vault configured: pass --vault <dir> or set KB_VAULT_DIR');
  }
  const dir = path.resolve(expandHome(vaultInput.trim()));

  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    throw new CliError(`vault directory not found: ${dir}`);
  }
  if (!stat.isDirectory()) {
    throw new CliError(`vault path is not a directory: ${dir}`);
  }

  const projects = loadRegistryProjects(path.join(dir, 'registry.yaml'));
  const notes = walkMarkdownFiles(dir).map((absPath) => {
    const relPath = toPosix(path.relative(dir, absPath));
    return parseNote(absPath, relPath);
  });

  return { dir, notes, projects };
}
