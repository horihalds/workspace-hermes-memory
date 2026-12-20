# Workspace Hermes Memory

A standalone, dependency-free reimplementation of
[`pi-hermes-memory`](../reference/pi-hermes-memory) for Pi. It keeps durable
memory, searches past sessions with SQLite FTS5, manages procedural skills, and
runs the same learning loop (background review, correction capture, session
flush, consolidation) — without Effect, `stream-json`, or `strip-ansi`.

## Key difference: the database lives in the workspace

The SQLite database is **always** stored under a `memory` subdirectory of the
active workspace root:

```text
<workspaceRoot>/memory/memory.sqlite
```

`workspaceRoot` is the nearest ancestor containing a `.git` entry (file or
directory, so linked worktrees stay isolated) or the current working directory
outside Git. The database is never created under `~/.pi/agent/` (or
`$PI_CODING_AGENT_DIR`). A legacy `sessions.db` found in the old Pi extension
directory (or at the old workspace-root location) is moved to
`memory/memory.sqlite` on first use when the database does not already exist.

Markdown memory files, configuration, standing instructions, and global skills
stay under the Pi agent root (default `~/.pi/agent`), matching the reference
project:

```text
~/.pi/agent/
├── hermes-memory-config.json
├── pi-hermes-memory/
│   ├── MEMORY.md
│   ├── USER.md
│   ├── failures.md
│   ├── STANDING.md
│   └── skills/<slug>/SKILL.md
├── projects-memory/<project>/MEMORY.md
└── sessions/                 # Pi session JSONL source for indexing
```

## Features

- **Two-tier Markdown memory**: `MEMORY.md`, `USER.md`, project memory, and
  categorized `failures.md`, separated by `§` entries with metadata comments
  and atomic temp-file writes.
- **Action-specific tools**: `memory_add`, `memory_replace`, `memory_remove`,
  `memory_search`, `session_search`, and `skill_manage`.
- **SQLite FTS5 search**: trigram tokenizer, natural-language broadening, raw
  `OR`/`AND`/`NOT` operators, quoted phrases, and literal fallback.
- **Session indexing**: automatic live/background indexing of Pi JSONL
  sessions, `/memory-index-sessions` bulk import, retention pruning, exclusion
  globs, and optional anchor-mode search.
- **Policy-only default**: injects a compact memory policy instead of full
  memory blocks; `legacy-inject` mode restores full prompt injection with
  `<memory-context>` fencing.
- **Content scanner**: blocks prompt injection, invisible Unicode, secret
  patterns, and credential leakage on every memory, skill, and standing write.
- **Standing instructions**: bounded user-authored rules injected in every
  mode; only `/memory-pin` or direct file edits can write them.
- **Procedural skills**: Pi-native `SKILL.md` files with structured body
  fields, section patching, duplicate/similarity guards, and optional
  repository storage.
- **Learning loop**: background review (turn/tool-call thresholds), immediate
  correction capture, pre-compaction/shutdown flush, and manual/automatic
  consolidation with direct completion plus `pi -p` subprocess fallback.
- **Commands**: `/memory-insights`, `/memory-skills`, `/memory-consolidate`,
  `/memory-interview`, `/memory-switch-project`, `/memory-index-sessions`,
  `/memory-sync-markdown`, `/memory-preview-context`, `/memory-pin`,
  `/learn-memory-tool`.

## Dependencies

Zero runtime dependencies. Only Node.js built-ins are used, including the
built-in `node:sqlite` module (Node >= 22.19). Pi packages are optional peer
dependencies; direct LLM completion is loaded dynamically from
`@earendil-works/pi-ai` when present, with the active Pi model registry used
when available.

## Usage

Install as a Pi package (or load `src/index.js` as an extension):

```json
{
  "pi": {
    "extensions": ["./src/index.js"]
  }
}
```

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
  resolveWorkspaceRoot,
} from "./src/index.js";

const db = new DatabaseManager(process.cwd());
// db.getDatabasePath() === "<workspaceRoot>/memory/memory.sqlite"
```

Key modules are also exported from `package.json` (`./config`, `./paths`,
`./store/memory-store`, `./store/db`, `./store/sqlite-memory-store`,
`./store/session-indexer`, `./store/session-search`, `./store/session-parser`,
`./store/skill-store`, `./store/standing-instructions`,
`./store/content-scanner`).

## Configuration

Configuration is read from `$PI_CODING_AGENT_DIR/hermes-memory-config.json` or
`~/.pi/agent/hermes-memory-config.json`. It accepts the same keys and defaults
as the reference extension, including `memoryMode`, `memoryPolicyStyle`,
`memoryCharLimit`, `userCharLimit`, `projectCharLimit`, `reviewEnabled`,
`reviewTransport`, `correctionDetection`, `consolidationTimeoutMs`,
`memoryOverflowStrategy`, `sessionSearch`, `sessionRetentionDays`,
`sessionIndexExclude`, `userMessageCustomTypes`, `standingInstructionsEnabled`,
`skillsEnabled`, `projectSkillsLocation`, and model overrides.

The database location is intentionally not configurable; it always resolves to
the workspace root.
