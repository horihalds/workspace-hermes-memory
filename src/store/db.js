import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA_SQL } from "./schema.js";
import { DATABASE_CLOSED_MESSAGE, DATABASE_FILENAME } from "../constants.js";
import { resolveDatabasePath, resolveWorkspaceRoot } from "../paths.js";

export { DATABASE_CLOSED_MESSAGE };

export function isDatabaseClosedError(error) {
  return error instanceof Error && error.message === DATABASE_CLOSED_MESSAGE;
}

export function isDatabaseBusyError(error) {
  if (!error || isDatabaseClosedError(error)) return false;
  const message = (error instanceof Error ? error.message : String(error?.message ?? "")).toLowerCase();
  return message.includes("database is locked") || message.includes("database table is locked") || message.includes("sqlite_busy");
}

export function isDatabaseCorruptionError(error) {
  if (!error) return false;
  const code = typeof error === "object" && "code" in error ? String(error.code) : "";
  if (code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB") return true;
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return message.includes("database disk image is malformed")
    || message.includes("file is not a database")
    || message.includes("database schema is corrupt")
    || message.includes("malformed database schema");
}

/**
 * DatabaseManager owns one SQLite connection for a workspace.
 *
 * By design the database file always lives at `<workspaceRoot>/memory/memory.sqlite`,
 * never under the Pi agent directory. Pass a workspace directory (or cwd) to
 * the constructor; the workspace root is resolved to its Git top-level folder
 * when inside a repository.
 */
export class DatabaseManager {
  constructor(workspaceOrOptions = process.cwd(), options = {}) {
    let workspaceDir = workspaceOrOptions;
    let opts = options;
    if (workspaceOrOptions && typeof workspaceOrOptions === "object") {
      opts = workspaceOrOptions;
      workspaceDir = opts.workspaceDir ?? opts.cwd ?? process.cwd();
    }
    const userMessageCustomTypes = opts.userMessageCustomTypes ?? [];
    this.userMessageCustomTypes = Object.freeze([...new Set(userMessageCustomTypes)].sort());
    this.sessionProjectionKey = JSON.stringify(this.userMessageCustomTypes);
    this.dbPath = opts.databasePath
      ? path.resolve(opts.databasePath)
      : resolveDatabasePath(workspaceDir, opts.databaseFilename ?? DATABASE_FILENAME);
    this.workspaceRootDir = resolveWorkspaceRoot(workspaceDir);
    this.db = null;
    this.closed = false;
    this.openGuard = null;
    this.quickCheckOnOpen = opts.quickCheckOnOpen !== false;
    this.lastRecovery = null;
  }

  setOpenGuard(guard) {
    this.openGuard = guard;
  }

  setQuickCheckOnOpen(enabled) {
    this.quickCheckOnOpen = enabled;
  }

  getDatabasePath() {
    return this.dbPath;
  }

  /**
   * Rebind this manager to a workspace directory (closing any open handle).
   * Used when a session or tool call supplies a working directory.
   */
  setWorkspace(workspaceDir) {
    const nextPath = resolveDatabasePath(workspaceDir, DATABASE_FILENAME);
    if (nextPath === this.dbPath) return this.dbPath;
    if (this.db) {
      const db = this.db;
      this.db = null;
      try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* ignore */ }
      try { db.close(); } catch { /* ignore */ }
    }
    this.closed = false;
    this.dbPath = nextPath;
    this.workspaceRootDir = resolveWorkspaceRoot(workspaceDir);
    return this.dbPath;
  }

  get workspaceRoot() {
    return this.workspaceRootDir;
  }

  getDb() {
    if (this.closed) throw new Error(DATABASE_CLOSED_MESSAGE);
    if (!this.db) {
      this.openGuard?.();
      this.db = this.open();
    }
    return this.db;
  }

  open() {
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    try {
      return this.openUnchecked();
    } catch (error) {
      if (!isDatabaseCorruptionError(error)) throw error;
      this.recoverFromCorruption(error);
      return this.openUnchecked();
    }
  }

  openUnchecked() {
    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA foreign_keys = ON");
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec(SCHEMA_SQL);
      if (this.quickCheckOnOpen) {
        try {
          const row = db.prepare("PRAGMA quick_check").get();
          const verdict = row ? Object.values(row)[0] : "ok";
          if (verdict !== "ok") {
            db.close();
            const err = new Error(`Database integrity check failed: ${verdict}`);
            err.code = "SQLITE_CORRUPT";
            throw err;
          }
        } catch (error) {
          if (isDatabaseCorruptionError(error)) {
            try { db.close(); } catch { /* ignore */ }
            throw error;
          }
          // Non-corruption quick_check errors are non-fatal.
        }
      }
      return db;
    } catch (error) {
      try { db.close(); } catch { /* ignore */ }
      throw error;
    }
  }

  withBusyTimeout(busyTimeoutMs, operation) {
    const db = this.getDb();
    let previous = 5000;
    try {
      const row = db.prepare("PRAGMA busy_timeout").get();
      if (row) previous = Number(Object.values(row)[0]) || 5000;
    } catch { /* ignore */ }
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}`);
    try {
      return operation();
    } finally {
      if (this.db === db) {
        try { db.exec(`PRAGMA busy_timeout = ${previous}`); } catch { /* ignore */ }
      }
    }
  }

  withCorruptionRecovery(operation) {
    try {
      return operation();
    } catch (error) {
      if (!isDatabaseCorruptionError(error)) throw error;
      this.recoverFromCorruption(error);
      return operation();
    }
  }

  recoverFromCorruption(cause) {
    const stamp = Date.now();
    const backups = [];
    try { this.closeWithoutCheckpoint(); } catch { /* ignore */ }
    for (const suffix of ["", "-wal", "-shm"]) {
      const source = this.dbPath + suffix;
      if (!fs.existsSync(source)) continue;
      const backup = `${source}.corrupt-${stamp}`;
      try {
        fs.renameSync(source, backup);
        backups.push(backup);
      } catch {
        try { fs.unlinkSync(source); } catch { /* ignore */ }
      }
    }
    this.closed = false;
    const recovery = {
      strategy: "rebuilt",
      backupPaths: backups,
      error: cause instanceof Error ? cause.message : String(cause ?? ""),
    };
    this.lastRecovery = recovery;
    return recovery;
  }

  transaction(work) {
    const db = this.getDb();
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work(db);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  }

  closeWithoutCheckpoint() {
    if (this.db) {
      try { this.db.close(); } catch { /* ignore */ }
      this.db = null;
    }
  }

  close() {
    this.closed = true;
    if (this.db) {
      const db = this.db;
      this.db = null;
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } catch { /* best effort */ }
      try {
        db.close();
      } catch { /* ignore */ }
    }
  }
}
