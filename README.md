# kb-drift-check

Zero-dependency git hook and GitHub Action CLI that checks whether changed files may have made [`local-kb`](https://github.com/dadg-tech/local-kb) notes stale.

It reads a `local-kb` vault, inspects a commit range, the git index, or an explicit file list, and reports affected `kb://...` notes.

- Node.js **>= 20**, ESM, **zero runtime dependencies**
- Text, JSON, and GitHub workflow-command output
- Warning-only by default; `--strict` turns drift into exit code `1`
- No network calls, no telemetry

## Quick start

```bash
git clone https://github.com/dadg-tech/kb-drift-check.git
cd kb-drift-check
npm link                 # optional: exposes the kb-drift-check command

export KB_VAULT_DIR=~/kb-vault
kb-drift-check --repo ~/projects/orders-api --base origin/main --head HEAD
```

Or run it without installing:

```bash
node bin/kb-drift-check.mjs --vault ~/kb-vault --repo ~/projects/orders-api --base origin/main
```

## Usage

```text
kb-drift-check --vault <dir> [selection] [options]

Selection (pick one):
  --base <ref> --head <ref>  Compare merge-base(base, head) to head (head defaults to HEAD)
  --staged                   Check staged changes (pre-commit)
  --files <a,b>              Check explicit changed files (repeatable; skips git diff)

Options:
  --vault <dir>      local-kb vault directory (default: $KB_VAULT_DIR)
  --repo <dir>       Git repository (default: current directory)
  --project <slug>   Override the project slug used for repository matching
  --format <fmt>     text (default), json, or github
  --strict           Exit 1 when drift is detected
  --help, --version
```

With no selection, the latest commit is checked (`HEAD~1..HEAD`; a root commit is compared against the empty tree).

`--base`/`--head` uses a three-dot diff (`base...head`). If there is no merge base, it falls back to a direct two-tree diff. `--staged` reads the index only (`git diff --cached`). `--files` skips `git diff`; git is only queried for `--project` auto-detection when `--project` is omitted. With `--files --project <slug>`, git is not invoked at all, so it works outside a repository.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Clean, or drift reported without `--strict` |
| `1` | Drift reported with `--strict` |
| `2` | Usage or configuration error (bad option, missing vault, bad ref, not a git repository) |

## How notes are matched

Every Markdown file under the vault is scanned. Frontmatter is parsed with a small built-in YAML reader that handles the subset used by `local-kb` (`watched_paths`, `projects`, lists, maps, and inline arrays).

A frontmatter glob matches when any of these fields exists:

- `watched_paths`, `watch_paths`, `watched`
- `paths`, `watch`, `watches`
- `files`, `globs`, `glob`, `file_globs`

A field can be a list, a single string, or a `{ projectSlug: [globs...] }` map such as `local-kb`'s `watched_paths`. A map is scoped to the repository's project; if the repository is not mapped to a project, all entries are used.

**Glob syntax:** `*` matches within a path segment, `**` crosses directories, `?` matches one character, `{ts,js}` chooses alternatives, and `[0-9]` matches a character class. A pattern without a slash matches the basename at any depth (`*.md` matches `docs/guide.md`). A trailing slash means a directory (`deploy/` is `deploy/**`).

**Project matching:** the repository is mapped to a project slug by:

1. `--project <slug>`
2. `registry.yaml` `root_path` (real paths must match)
3. git `origin` remote vs the registry project's `remote`
4. repository directory basename equal to the project slug

If a note belongs to the mapped project and has **no** frontmatter globs selected for this repository, the note is project-wide: every changed file in the repository drifts it. As soon as globs are defined, only those globs (and body references) apply, so unrelated files in the same repository do not warn.

**Body references:** file paths and globs referenced in the note body also match. Inline code spans (`` `package.json` ``, `` `deploy/` ``, `` `src/orders/service.ts` ``) and plain path-like tokens (`docs/guide.md`) are recognized; fenced code blocks are ignored. A body directory with a trailing slash (`deploy/`) is treated as `deploy/**`.

Example note:

```markdown
---
id: contracts/order-events
kind: contract
title: Order Events Contract
projects: [orders-api, billing-worker]
watched_paths:
  orders-api:
    - src/events/**
  billing-worker:
    - src/consumers/**
---

## Boundary
- See `src/events/envelope.ts` for the envelope fields.
```

## Output formats

### `text` (default)

```text
kb-drift-check: 1 note may be stale (1 changed file, 4 notes scanned)

kb://contracts/order-events - Order Events Contract
  note: contracts/order-events.md
  src/events/envelope.ts
    - glob: src/events/**

Review these notes and update the stale ones (for example: kb capture --update).
```

### `json`

Prints one JSON object with `ok`, `drift`, `strict`, `exitCode`, `mode`, `vault`, `repo`, `project`, `range`, `summary`, `changedFiles`, and `drifted`. Each drifted note carries `uri`, `id`, `title`, `kind`, `path`, `projects`, and `matches` (`{ file, reason, pattern }`, where `reason` is `glob`, `body`, or `project`).

### `github`

Prints one `::warning` workflow command per drifted note and stays silent when clean:

```text
::warning file=contracts/order-events.md,title=kb-drift-check%3A kb%3A//contracts/order-events may be stale::kb://contracts/order-events may be stale: 1 changed file matched (src/events/envelope.ts (glob: src/events/**)). Review the note.
```

## Git hooks

### Pre-commit (`--staged`)

```sh
cat > .git/hooks/pre-commit <<'EOF'
#!/bin/sh
exec kb-drift-check --vault "$HOME/kb-vault" --staged
EOF
chmod +x .git/hooks/pre-commit
```

Add `--strict` to block commits when drift is detected.

### Pre-push

Copy [`examples/pre-push`](examples/pre-push) to `.git/hooks/pre-push` and make it executable. It checks every pushed branch range and is warning-only by default; set `KB_DRIFT_STRICT=1` to block the push on drift. It expects `kb-drift-check` on `PATH` (for example via `npm link`) or `KB_DRIFT_CHECK_BIN=/abs/path/to/bin/kb-drift-check.mjs`.

## GitHub Action

`action.yml` is a composite action. Check out with full history so merge bases are available, and make the vault available in the job (set `KB_VAULT_DIR` or pass `vault`):

```yaml
jobs:
  kb-drift:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: dadg-tech/kb-drift-check@v0.1.0
        with:
          vault: ${{ github.workspace }}/kb-vault
          # base: origin/main        # defaults to PR base SHA / push before SHA / latest commit
          # head: HEAD               # used when a base ref is available
          # strict: true             # fail the job instead of only warning
```

| Input | Default | Purpose |
| --- | --- | --- |
| `vault` | `''` | Vault path; falls back to `KB_VAULT_DIR` |
| `base` | `''` | Base ref; falls back to PR base SHA, push `before` SHA, or latest commit |
| `head` | `''` | Head ref (defaults to `HEAD`; only used with a base ref) |
| `files` | `''` | Explicit changed files; skips git diff |
| `staged` | `false` | Check staged changes instead of a range |
| `strict` | `false` | Fail the step when drift is detected |
| `format` | `github` | `github`, `text`, or `json` |
| `repo` | `.` | Repository directory |
| `project` | `''` | Override the project slug |
| `node-version` | `20` | Node.js version for the CLI |

## Development

```bash
npm test
```

The suite uses Node's built-in test runner and runs against real temporary git repositories and vaults. CI runs it on Node 20 and 22. There is nothing to install.

## License

MIT © 2026 Gleb / TaWerKa111

## Path rules v1

Set `KB_PATH_RULES=v1` to validate watched patterns. Omit the variable to keep legacy behavior.
The release includes `src/path-v1.mjs` and `src/path-v1.json` with the source checksum and compatibility cases.
Copy both files together. Run `npm test` to verify the snapshot.
Patterns support basename matches, directory suffixes, wildcards, classes, and up to 64 brace alternatives.
Unsupported syntax produces a diagnostic. Repository discovery and literal body references keep their own rules.

## Check instruction paths without a vault

Run `kb-drift-check --instructions --base HEAD^ --head HEAD --project orders --strict`.
This mode compares two committed trees. It ignores the working directory and reads no vault.
It checks Markdown links and inline code paths in AGENTS.md and CLAUDE.md at any depth.
Use repository-relative revision names and an explicit project slug for stable IDs across clones.
Targets resolve relative to the instruction file. URLs and fenced examples are skipped.
Dynamic paths and symlinks stay unknown. A possible repository-root match is a candidate.
The scanner does not execute instructions or parse every Markdown extension.

The [finding/v1 schema](src/finding-v1.schema.json) describes the JSON output.
Line movement preserves finding IDs. A run ID identifies the project, revisions and analyzer version.
Only new invalid references trigger exit 1 with `--strict`.
An unavailable base gives an unknown report and exit 2. The default base is the parent of HEAD.

## Run a read-only instruction check

The scanner reads committed package manifests. It checks literal npm run commands in inline code and fenced examples.
It resolves a nearby package, an explicit workspace name or path, and a literal cd followed by &&.
Dynamic commands or ambiguous workspaces cannot confirm a missing script.
Use `--new-only` with `--instructions` to keep new violations. The doctorScripts adapter accepts agents-doctor JSON 1.0.0.

```yaml
on: pull_request
permissions:
  contents: read
jobs:
  instructions:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: dadg-tech/kb-drift-check@main
        id: drift
        with:
          project: orders
          instructions: 'true'
          new-only: 'true'
```

Use a reviewed commit containing instruction mode when deploying this example.
The report stays on the runner at `steps.drift.outputs.report`. The step summary includes counts only.
No upload, comments, secrets, npm install or MCP setup are required. Strict mode returns 1 for new violations.
Missing history or a failed check returns 2.

## Optional policies and contracts

The base revision may contain .kb-drift-exceptions.json, an array of objects with rule, scope
(the exact finding ID), owner, reason and expires (inclusive UTC date YYYY-MM-DD).
Suppressed findings remain available under suppressed. Review edits to this file separately.

Use --instructions with --policy '{"mode":"simulate","rules":["npm-script"],"owner":"platform"}'.
The matching Action input is policy. Enable enforce only after approval. Remove the policy to disable
it and leave --strict unset. Legacy strict is independent. Keep action inputs under trusted control.
The publish helper is deliberately disconnected until a trusted host supplies approval, precision
and an API bound to the repository and PR. It accepts only repo, number, head and count.

Run oasdiff breaking old.json new.json --format json with version 1.11.7 in a trusted offline job.
Pass its local output to kb-drift-check --oasdiff result.json 1.11.7 orders v1 v2.
The adapter reads JSON only. A breaking schema does not prove a client failure.
