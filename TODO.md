# Cleanup TODO

## Finish removing the "Hermes" identity
- [x] Rename `registerWorkspaceHermesMemory` to `registerWorkspaceKnowledgeBase` (keep an alias if needed).
- [x] Rename or remove `PI_HERMES_MEMORY_CHILD` (nothing currently sets it).
- [x] Consider migrating config to `memory/config.json`, while still reading `hermes-memory-config.json` as a legacy fallback.
- [x] Decide whether to rename package `workspace-hermes-memory` (or keep it for publishing compatibility).
  - Kept as `workspace-hermes-memory` for publishing compatibility.

## Prune unused/legacy APIs
- [x] Remove unused SQLite helpers:
  - [x] `replaceSyncedMemories`
  - [x] `removeSyncedMemories`
  - [x] `getMemories`
  - [x] `removeMemory`
  - [x] `touchMemory`
  - [x] `getRecentFailures`
- [x] Remove unused constants:
  - [x] `MAX_CONSOLIDATION_ROUNDS`
  - [x] `DEFAULT_OVERFLOW_COOLDOWN_MS`
  - [x] `OVERFLOW_EPISODE_FILE`
- [x] Check whether the `applyReviewOperations` re-export from `handlers.js` is still needed.
  - No longer needed; removed the re-export.

## Tighten terminology
- [x] Replace remaining prompt wording like "project conventions" with "workspace conventions" if zero project-oriented language is desired.
- [x] Rename `projectUserMessage` in `types.js` to something like `asUserMessage`.
- [x] Update comments in `content-scanner.js` and `constants.js` to say "adapted from" rather than carrying old upstream names.

## Simplify session indexing further
- [x] Document the coupling to Pi's session directory encoding in one place.
- [x] Review `sessionDirMatchesWorkspace` prefix heuristic for edge cases and tighten if possible.
- [x] Consider storing sessions in a single workspace DB without now-meaningless grouping metadata.
  - Already a single workspace DB; session rows retain only `cwd` for workspace validation.

## Clarify workspace memory limits
- [x] Either document that failure memory uses `memoryCharLimit * 2`, or add a dedicated `failureCharLimit`.
  - Documented in README: failure memory uses `memoryCharLimit * 2`.
- [x] Make sure README clearly explains the difference between `policy-only` and `legacy-inject` and what is actually injected.

## Tighten package surface
- [x] Reduce `src/index.js` exports and `package.json` exports to the documented public API only.
- [x] Delete or stop exporting internal store helpers that no longer fit the workspace-only model.
