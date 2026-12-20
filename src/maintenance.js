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

function isSafeProjectName(name, root) {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\") || path.isAbsolute(name)) return false;
  const dir = path.resolve(root, name);
  return path.dirname(dir) === path.resolve(root) && path.basename(dir) === name;
}

function resolveAuthoritativeMemoryFile(root, projectName) {
  if (!isSafeProjectName(projectName, root)) return null;
  const projectDir = path.join(root, projectName);
  try {
    const stat = fs.lstatSync(projectDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
  } catch (error) {
    if (error?.code !== "ENOENT") return null;
    return path.join(path.resolve(root), projectName, MEMORY_FILE);
  }
  const memoryFile = path.join(projectDir, MEMORY_FILE);
  try {
    const stat = fs.lstatSync(memoryFile);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
  } catch (error) {
    if (error?.code !== "ENOENT") return null;
  }
  return memoryFile;
}

export function scanProjectMemoryFiles(projectsRoot) {
  const projects = new Map();
  if (!fs.existsSync(projectsRoot)) return projects;
  for (const name of fs.readdirSync(projectsRoot)) {
    if (!isSafeProjectName(name, projectsRoot)) continue;
    const memoryFile = resolveAuthoritativeMemoryFile(projectsRoot, name);
    if (memoryFile && fs.existsSync(memoryFile)) projects.set(name, memoryFile);
  }
  return projects;
}

export async function syncMarkdownMemoriesToSqlite(dbManager, globalDir, projectsMemoryDir = "projects-memory", agentRoot, options = {}) {
  const counters = {
    filesScanned: 0,
    entriesScanned: 0,
    imported: 0,
    skipped: 0,
    removed: 0,
    warnings: [],
    projectCount: 0,
  };

  const reconcileFile = (filePath, target, project = null) => {
    const exists = Boolean(filePath && fs.existsSync(filePath));
    let entries = [];
    try {
      entries = exists ? readEntries(filePath) : [];
    } catch (error) {
      counters.warnings.push(`${target}${project ? `/${project}` : ""}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    try {
      const result = target === "failure"
        ? reconcileMarkdownFailureScopes(dbManager, entries, options)
        : reconcileMarkdownMemoryScope(dbManager, entries, target, project, options);
      if (exists) counters.filesScanned++;
      counters.entriesScanned += entries.length;
      counters.imported += result.inserted;
      counters.skipped += result.existing;
      counters.removed += result.removed;
      if (result.degraded) counters.warnings.push(`${target}: FTS5 search index error (${result.degradedReason}); run /memory-sync-markdown to rebuild`);
    } catch (error) {
      counters.warnings.push(`${target}${project ? `/${project}` : ""}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  reconcileFile(path.join(globalDir, MEMORY_FILE), "memory");
  reconcileFile(path.join(globalDir, USER_FILE), "user");
  reconcileFile(path.join(globalDir, FAILURE_FILE), "failure");

  const projectsRoot = path.resolve(agentRoot, projectsMemoryDir);
  const scoped = options.onlyProjects ?? null;
  if (scoped) {
    const unique = new Set(scoped);
    for (const name of unique) {
      const file = resolveAuthoritativeMemoryFile(projectsRoot, name);
      reconcileFile(file, "memory", name);
    }
    counters.projectCount = unique.size;
    return counters;
  }

  const projectFiles = scanProjectMemoryFiles(projectsRoot);
  const mirrored = dbManager.getDb().prepare("SELECT DISTINCT project FROM memories WHERE project IS NOT NULL AND target = 'memory'").all();
  const names = new Set([...projectFiles.keys(), ...mirrored.map((r) => r.project)]);
  for (const name of names) {
    const file = projectFiles.get(name) ?? resolveAuthoritativeMemoryFile(projectsRoot, name);
    reconcileFile(file, "memory", name);
  }
  counters.projectCount = names.size;
  return counters;
}

/**
 * Copy legacy extension-root markdown files into the new global memory dir.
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
 * so the database always lives in the workspace. Handles two legacy locations:
 * the old workspace-root `sessions.db` and the Pi agent directory. Only runs
 * when the current database does not already exist.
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
      if (fs.existsSync(from)) {
        fs.renameSync(from, target + suffix);
      }
    }
    return true;
  } catch {
    return false;
  }
}

export async function migrateThenSyncMarkdownMemories(dbManager, legacyDir, globalDir, projectsMemoryDir, agentRoot, options = {}) {
  if (legacyDir) migrateLegacyMarkdownFiles(legacyDir, globalDir);
  return syncMarkdownMemoriesToSqlite(dbManager, globalDir, projectsMemoryDir, agentRoot, options);
}
