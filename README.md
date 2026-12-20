# Workspace Knowledge Base for Pi

A standalone, dependency-free memory extension for Pi. It turns the active
workspace into a durable, searchable knowledge base: workspace conventions,
architecture decisions, commands, user preferences, failures, standing rules,
and past sessions all live together and survive across sessions.

Every workspace is completely isolated. The extension only reads and writes
knowledge for the active workspace and never shares memory, sessions, or
configuration with any other directory.

The extension is a small reimplementation of `pi-hermes-memory` with zero
runtime dependencies — no Effect, `stream-json`, or `strip-ansi`.

## Storage: everything belongs to the workspace

Every memory artifact is stored under `<workspaceRoot>/memory/`:

```text
<workspaceRoot>/memory/
├── memory.sqlite              # SQLite FTS5 search mirror + workspace session index
├── config.json                # optional per-workspace configuration
├── MEMORY.md                  # workspace notes, conventions, architecture decisions
├── USER.md                    # user profile and preferences
├── failures.md                # categorized failures, corrections, lessons
└── STANDING.md                # always-injected standing instructions
```

`workspaceRoot` is the nearest ancestor containing a `.git` entry (file or
directory, so linked worktrees stay isolated) or the current working directory
outside Git. Nothing is written under `~/.pi/agent/` (or
`$PI_CODING_AGENT_DIR`); Pi's session JSONL files are only read from there to
index sessions that belong to the active workspace. Sessions from other
workspaces are skipped and never indexed. A legacy `sessions.db` at the old
workspace-root location is moved to `memory/memory.sqlite` on first use when
the database does not already exist.

## Features

- **Workspace Markdown memory**: `MEMORY.md`, `USER.md`, and categorized
  `failures.md`, separated by `§` entries with metadata comments and atomic
  temp-file writes.
- **Action-specific tools**: `memory_add`, `memory_replace`, `memory_remove`,
  `memory_search`, and `session_search`.
- **Workspace-aware prompts**: the injected context identifies the active
  workspace and scopes memory guidance to its knowledge base.
- **SQLite FTS5 search**: trigram tokenizer, natural-language broadening, raw
  `OR`/`AND`/`NOT` operators, quoted phrases, and literal fallback for short
  terms.
- **Session indexing**: automatic live/background indexing of Pi JSONL
  sessions for this workspace, `/memory-index-sessions` bulk import, retention
  pruning, exclusion globs, and optional anchor-mode search.
- **Policy-only default**: injects only the workspace context block, the
  memory policy prompt (configurable via `memoryPolicyStyle`), and standing
  instructions. `MEMORY.md`, `USER.md`, and `failures.md` are not injected;
  the agent reads them on demand with `memory_search`. `legacy-inject` mode
  additionally injects the rendered Markdown memory blocks, wrapped in
  `<memory-context>` fencing.
- **Content scanner**: blocks prompt injection, invisible Unicode, secret
  patterns, and credential leakage on every memory and standing write.
- **Standing instructions**: bounded user-authored rules injected in every
  mode; only `/memory-pin` or direct file edits can write them.
- **Learning loop**: background review (turn/tool-call thresholds), immediate
  correction capture, pre-compaction/shutdown flush, and manual/automatic
  consolidation with direct completion plus `pi -p` subprocess fallback.
- **Commands**:
  - `/memory-insights` — inspect stored workspace knowledge
  - `/memory-consolidate` — compact memory stores
  - `/memory-interview` — pre-fill the user profile
  - `/memory-index-sessions` — import past sessions from this workspace
  - `/memory-sync-markdown` — reconcile Markdown with SQLite
  - `/memory-preview-context` — preview injected context
  - `/memory-pin` — manage standing instructions
  - `/learn-memory-tool` — show the compact usage guide

## Dependencies

Zero runtime dependencies. Only Node.js built-ins are used, including the
built-in `node:sqlite` module (Node >= 22.19). Pi packages are optional peer
dependencies; direct LLM completion is loaded dynamically from
`@earendil-works/pi-ai` when present, with the active Pi model registry used
when available.

## Usage

Install as a Pi package (or load `index.js` as an extension):

```json
{
  "pi": {
    "extensions": ["./index.js"]
  }
}
```

The package-root `index.js` re-exports `src/index.js` so Pi displays the local
checkout as `workspace-hermes-memory` rather than `src` at startup.

Run tests:

```bash
npm test
```

## Programmatic API

```js
import {
  DatabaseManager,
  MemoryStore,
  loadConfig,
  resolveDatabasePath,
  resolveWorkspaceMemoryDir,
  resolveWorkspaceRoot,
} from "./src/index.js";

const db = new DatabaseManager(process.cwd());
// db.getDatabasePath() === "<workspaceRoot>/memory/memory.sqlite"
// resolveWorkspaceMemoryDir() === "<workspaceRoot>/memory"
```

Key modules are also exported from `package.json` (`./config`, `./paths`,
`./store/memory-store`, `./store/db`, `./store/sqlite-memory-store`,
`./store/session-indexer`, `./store/session-search`, `./store/session-parser`,
`./store/standing-instructions`, `./store/content-scanner`).

## Configuration

Configuration is read from `<workspaceRoot>/memory/config.json`. The legacy
filename `hermes-memory-config.json` in the same directory is still read as a
fallback when `config.json` is absent. It accepts keys such as `memoryMode`,
`memoryPolicyStyle`, `memoryCharLimit`, `userCharLimit`, `reviewEnabled`,
`reviewTransport`, `correctionDetection`, `consolidationTimeoutMs`,
`memoryOverflowStrategy`, `sessionSearch`, `sessionRetentionDays`,
`sessionIndexExclude`, `userMessageCustomTypes`, `standingInstructionsEnabled`,
and model overrides.

Workspace memory limits are `memoryCharLimit` for `memory` (default 5000),
`userCharLimit` for `user` (default 5000), and twice `memoryCharLimit` for
`failure` memories (default 10000, i.e. `memoryCharLimit * 2`).

Memory storage locations are fixed under `<workspaceRoot>/memory/`; earlier
location/scope settings are ignored.
