import {contracts} from './contracts.mjs';
import { instructionReport } from './instructions.mjs';
import { readFileSync } from 'node:fs';
import { checkDrift } from './check.mjs';
import { CliError } from './errors.mjs';
import { formatError, formatReport } from './format.mjs';
import {
  assertRef,
  collectExplicitFiles,
  collectRangeFiles,
  collectStagedFiles,
  getRepoInfo,
  resolveDefaultBase,
} from './git.mjs';
import { resolveProjectSlug } from './project.mjs';
import { loadVault } from './vault.mjs';

const FORMATS = new Set(['text', 'json', 'github']);
const HELP_HINT = "Run 'kb-drift-check --help' for usage.";

export const HELP = `kb-drift-check - flag local-kb notes that changed files may have made stale

Usage:
  kb-drift-check --instructions [--new-only] [--base <ref> --head <ref>] [--strict]
  kb-drift-check --vault <dir> [selection] [options]

Selection (pick one):
  --base <ref> --head <ref>  Compare merge-base(base, head) to head (head defaults to HEAD)
  --staged                   Check staged changes (pre-commit)
  --files <a,b>              Check explicit changed files (repeatable; no git needed)

With no selection, checks the latest commit (HEAD~1..HEAD; a root commit is supported).

Options:
  --vault <dir>      local-kb vault directory (default: $KB_VAULT_DIR)
  --repo <dir>       Git repository (default: current directory)
  --project <slug>   Override the project slug used for repository matching
  --format <fmt>     Output format: text (default), json, or github
  --strict           Exit 1 when drift is detected (default: exit 0)
  -h, --help         Show this help
  -V, --version      Show version

Exit codes:
  0  clean, or drift reported without --strict
  1  drift reported with --strict
  2  usage or configuration error
`;

function packageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function usageError(message) {
  return new CliError(message, { hint: HELP_HINT });
}

function sniffFormat(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--format' && i + 1 < argv.length && FORMATS.has(argv[i + 1])) {
      return argv[i + 1];
    }
    if (arg.startsWith('--format=')) {
      const value = arg.slice('--format='.length);
      if (FORMATS.has(value)) return value;
    }
  }
  return 'text';
}

export function parseArgs(argv) {
  const options = {
    vault: null,
    repo: null,
    base: null,
    head: null,
    staged: false,
    strict: false,
    format: 'text',
    files: [],
    filesProvided: false,
    project: null,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      return options;
    }
    if (arg === '--version' || arg === '-V') {
      options.version = true;
      return options;
    }

    let name = arg;
    let inline;
    if (arg.startsWith('--') && arg.includes('=')) {
      const index = arg.indexOf('=');
      name = arg.slice(0, index);
      inline = arg.slice(index + 1);
    }

    const takeValue = (flag) => {
      if (inline !== undefined) return inline;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw usageError(`option ${flag} requires a value`);
      }
      i++;
      return next;
    };

    const rejectValue = (flag) => {
      if (inline !== undefined) throw usageError(`option ${flag} does not take a value`);
    };

    switch (name) {
      case '--new-only':
        rejectValue(name);
        options.newOnly = true;
        break;
      case '--instructions':
        rejectValue(name);
        options.instructions = true;
        break;
      case '--vault':
        options.vault = takeValue(name);
        break;
      case '--repo':
        options.repo = takeValue(name);
        break;
      case '--base':
        options.base = takeValue(name);
        break;
      case '--head':
        options.head = takeValue(name);
        break;
      case '--format':
        options.format = takeValue(name);
        break;
      case '--project':
        options.project = takeValue(name);
        break;
      case '--files':
        options.filesProvided = true;
        options.files.push(takeValue(name));
        break;
      case '--staged':
        rejectValue(name);
        options.staged = true;
        break;
      case '--policy':
        options.policy = JSON.parse(takeValue(name));
        break;
      case '--strict':
        rejectValue(name);
        options.strict = true;
        break;
      default:
        if (arg.startsWith('-')) throw usageError(`unknown option: ${arg}`);
        throw usageError(`unexpected argument: ${arg}`);
    }
  }

  return options;
}

export function validateOptions(options) {
  if (!FORMATS.has(options.format)) {
    throw usageError(`invalid --format: ${options.format} (expected text, json, or github)`);
  }

  if (options.filesProvided && options.staged) {
    throw usageError('--files and --staged cannot be combined');
  }
  if (options.filesProvided && (options.base !== null || options.head !== null)) {
    throw usageError('--files cannot be combined with --base or --head');
  }
  if (options.staged && (options.base !== null || options.head !== null)) {
    throw usageError('--staged cannot be combined with --base or --head');
  }
  if (options.head !== null && options.base === null) {
    throw usageError('--head requires --base');
  }
  if (options.base !== null) assertRef(options.base, '--base');
  if (options.head !== null) assertRef(options.head, '--head');

  if (options.vault !== null && !options.vault.trim()) {
    throw usageError('--vault requires a non-empty directory');
  }
  if (options.repo !== null && !options.repo.trim()) {
    throw usageError('--repo requires a non-empty directory');
  }
  if (options.project !== null) {
    const slug = options.project.trim();
    if (!slug) throw usageError('--project requires a non-empty slug');
    options.project = slug;
  }
}

function splitFileArgs(values) {
  return values.flatMap((value) => String(value).split(/\r?\n|,/)).map((value) => value.trim()).filter(Boolean);
}

export async function run(argv) {
  let format = sniffFormat(argv);
  try {
    if (argv[0] === '--oasdiff') {
      const result = contracts(...argv.slice(1));
      process.stdout.write(JSON.stringify(result)+'\n');
      return result.status === 'unknown' ? 2 : 0;
    }
    const options = parseArgs(argv);

    if (options.help) {
      process.stdout.write(HELP);
      return 0;
    }
    if (options.version) {
      process.stdout.write(`${packageVersion()}\n`);
      return 0;
    }

    validateOptions(options);
    format = options.format;

    if (options.newOnly && !options.instructions) throw usageError('--new-only requires --instructions');
    if (options.instructions) {
      if (options.staged || options.filesProvided || options.vault || format === 'github') {
        throw usageError('--instructions requires Git snapshots and emits JSON');
      }
      const repo = getRepoInfo(options.repo ?? process.cwd());
      if (!repo.root) throw usageError('not a Git repository');
      const report = instructionReport(repo.root, options);
      process.stdout.write(JSON.stringify(report) + '\n');
      return report.exitCode;
    }

    const vaultInput = options.vault !== null ? options.vault : process.env.KB_VAULT_DIR || '';
    if (!vaultInput.trim()) {
      throw new CliError('no vault configured: pass --vault <dir> or set KB_VAULT_DIR', { hint: HELP_HINT });
    }

    const vault = loadVault(vaultInput);
    // `--files` with an explicit `--project` needs no git lookup at all.
    const useGit = !(options.filesProvided && options.project);
    const repo = getRepoInfo(options.repo !== null ? options.repo : process.cwd(), { useGit });
    const project = resolveProjectSlug({ repo, vault, override: options.project || '' });

    let mode;
    let changedFiles;
    let range = null;

    if (options.filesProvided) {
      mode = 'files';
      changedFiles = collectExplicitFiles(splitFileArgs(options.files), repo);
    } else if (options.staged) {
      mode = 'staged';
      changedFiles = collectStagedFiles(repo);
    } else {
      mode = 'range';
      const base = options.base !== null ? options.base : resolveDefaultBase(repo);
      const head = options.head !== null ? options.head : 'HEAD';
      changedFiles = collectRangeFiles(repo, base, head);
      range = { base, head };
    }

    const result = checkDrift({
      notes: vault.notes,
      changedFiles,
      repoSlug: project,
    });

    const exitCode = options.strict && result.drifted.length > 0 ? 1 : 0;
    const report = {
      mode,
      vault: vault.dir,
      repo: repo.root || repo.input,
      project,
      range,
      changedFiles: result.changedFiles,
      notesScanned: result.notesScanned,
      drifted: result.drifted,
      strict: options.strict,
      exitCode,
    };

    process.stdout.write(formatReport(report, format));
    return exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const hint = error instanceof CliError ? error.hint : '';
    process.stderr.write(formatError(message, format, hint));
    return error instanceof CliError ? error.exitCode : 2;
  }
}
