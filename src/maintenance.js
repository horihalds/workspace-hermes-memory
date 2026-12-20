import * as fs from "node:fs";
import * as path from "node:path";
import { ENTRY_DELIMITER, MEMORY_FILE, USER_FILE, FAILURE_FILE, DATABASE_DIR, DATABASE_FILENAME, LEGACY_DATABASE_FILENAME } from "./constants.js";
import {
  reconcileMarkdownFailureScopes,
  reconcileMarkdownMemoryScope,
} from "./store/sqlite-memory-store.js";

function readEntries(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf-8").trim();
  if (!raw) return [];
  return raw.split(ENTRY_DELIMITER).map((entry) => entry.trim()).filter(Boolean);
}

export async function syncMarkdownMemoriesToSqlite(dbManager, globalDir, options = {}) {
  const counters = {
    filesScanned: 0,
    entriesScanned: 0,
    imported: 0,
    skipped: 0,
    removed: 0,
    warnings: [],
  };

  const reconcileFile = (filePath, target) => {
    const exists = Boolean(filePath && fs.existsSync(filePath));
    let entries = [];
    try {
      entries = exists ? readEntries(filePath) : [];
    } catch (error) {
      counters.warnings.push(`${target}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    try {
      const result = target === "failure"
        ? reconcileMarkdownFailureScopes(dbManager, entries, options)
        : reconcileMarkdownMemoryScope(dbManager, entries, target, options);
      if (exists) counters.filesScanned++;
      counters.entriesScanned += entries.length;
      counters.imported += result.inserted;
      counters.skipped += result.existing;
      counters.removed += result.removed;
      if (result.degraded) counters.warnings.push(`${target}: FTS5 search index error (${result.degradedReason}); run /memory-sync-markdown to rebuild`);
    } catch (error) {
      counters.warnings.push(`${target}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  reconcileFile(path.join(globalDir, MEMORY_FILE), "memory");
  reconcileFile(path.join(globalDir, USER_FILE), "user");
  reconcileFile(path.join(globalDir, FAILURE_FILE), "failure");
  return counters;
}

/**
 * Copy legacy extension-root markdown files into the workspace memory dir.
 * Existing destination files win; old files are left in place as backup.
 */
export function migrateLegacyMarkdownFiles(legacyDir, globalDir) {
  if (!legacyDir || path.resolve(legacyDir) === path.resolve(globalDir) || !fs.existsSync(legacyDir)) return;
  for (const name of [MEMORY_FILE, USER_FILE, FAILURE_FILE, "STANDING.md"]) {
    const source = path.join(legacyDir, name);
    const dest = path.join(globalDir, name);
    if (!fs.existsSync(source) || fs.existsSync(dest)) continue;
    try {
      fs.mkdirSync(globalDir, { recursive: true });
      fs.copyFileSync(source, dest);
    } catch { /* best effort */ }
  }
}

/**
 * Move a legacy sessions.db generation into `<workspaceRoot>/memory/memory.sqlite`,
 * so the database always lives in the workspace.
 */
export function migrateLegacyDatabase(legacyDir, workspaceRoot) {
  if (!workspaceRoot) return false;
  const target = path.join(workspaceRoot, DATABASE_DIR, DATABASE_FILENAME);
  if (fs.existsSync(target)) return false;
  const sources = [
    path.join(workspaceRoot, LEGACY_DATABASE_FILENAME),
    ...(legacyDir ? [path.join(legacyDir, LEGACY_DATABASE_FILENAME), path.join(legacyDir, DATABASE_FILENAME)] : []),
  ];
  const source = sources.find((candidate) => fs.existsSync(candidate));
  if (!source) return false;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    for (const suffix of ["", "-wal", "-shm"]) {
      const from = source + suffix;
      if (fs.existsSync(from)) fs.renameSync(from, target + suffix);
    }
    return true;
  } catch {
    return false;
  }
}

export async function migrateThenSyncMarkdownMemories(dbManager, legacyDir, globalDir, options = {}) {
  if (legacyDir) migrateLegacyMarkdownFiles(legacyDir, globalDir);
  return syncMarkdownMemoriesToSqlite(dbManager, globalDir, options);
}
