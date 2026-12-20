import * as fs from "node:fs";
import * as path from "node:path";
import { isPathInside } from "../paths.js";
import { DEFAULT_MAX_MESSAGE_CONTENT_LENGTH } from "../constants.js";
import {
  classifySessionFile,
  getSessionFiles,
  parseSessionFile,
  parseSessionManagerSnapshot,
} from "./session-parser.js";

export const LAST_SESSION_BACKFILL_KEY = "last_session_backfill";

export function truncateMessageContent(content, maxLength = DEFAULT_MAX_MESSAGE_CONTENT_LENGTH) {
  if (content.length <= maxLength) return content;
  const notice = `\n... (truncated, ${content.length} chars total)\n`;
  const retainedLength = Math.max(0, maxLength - notice.length);
  const prefixLength = Math.ceil(retainedLength / 2);
  const suffixLength = Math.floor(retainedLength / 2);
  const suffix = suffixLength > 0 ? content.slice(-suffixLength) : "";
  return `${content.slice(0, prefixLength)}${notice}${suffix}`;
}

function upsertSessionFileMetadata(dbManager, filePath, sessionId, metadata, indexedAt = new Date()) {
  dbManager.getDb().prepare(`
    INSERT INTO session_files (path, session_id, size, mtime_ms, projection, indexed_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      session_id = excluded.session_id,
      size = excluded.size,
      mtime_ms = excluded.mtime_ms,
      projection = excluded.projection,
      indexed_at = excluded.indexed_at
  `).run(filePath, sessionId, metadata.size, metadata.mtimeMs, dbManager.sessionProjectionKey, indexedAt.toISOString());
}

function getFileMetadata(filePath) {
  const stat = fs.statSync(filePath);
  return { size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs) };
}

export function indexSession(dbManager, session, metadata) {
  return dbManager.withCorruptionRecovery(() => dbManager.transaction((db) => {
    const existing = db.prepare("SELECT id FROM sessions WHERE id = ?").get(session.id);
    db.prepare(`
      INSERT INTO sessions (id, cwd, started_at, ended_at, message_count)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET cwd = excluded.cwd,
        ended_at = COALESCE(excluded.ended_at, sessions.ended_at)
    `).run(session.id, session.cwd, session.startedAt, session.endedAt, session.messages.length);

    // Replace the session's messages so edits/removals stay consistent.
    db.prepare("DELETE FROM messages WHERE session_id = ?").run(session.id);
    const insert = db.prepare(`
      INSERT OR IGNORE INTO messages (id, session_id, role, content, timestamp, tool_calls, custom_type)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    let added = 0;
    for (const msg of session.messages) {
      added += insert.run(
        msg.id, session.id, msg.role, truncateMessageContent(msg.content),
        msg.timestamp, msg.toolCalls ? JSON.stringify(msg.toolCalls) : null, msg.customType ?? null,
      ).changes;
    }
    db.prepare(`
      UPDATE sessions
      SET cwd = ?, ended_at = COALESCE(ended_at, ?),
          message_count = (SELECT COUNT(*) FROM messages WHERE session_id = sessions.id)
      WHERE id = ?
    `).run(session.cwd, session.endedAt, session.id);
    if (metadata) upsertSessionFileMetadata(dbManager, metadata.path, session.id, metadata);
    return { sessionId: session.id, messagesIndexed: added, skipped: Boolean(existing) && added === 0 };
  }));
}

export function indexSessionFromFile(dbManager, filePath, options = {}) {
  try {
    const classification = classifySessionFile(filePath);
    if (classification === "non-session") return null;
    const metadata = getFileMetadata(filePath);
    if (!options.force) {
      const stored = dbManager.getDb().prepare("SELECT size, mtime_ms, projection FROM session_files WHERE path = ?").get(filePath);
      if (stored && stored.size === metadata.size && stored.mtime_ms === metadata.mtimeMs && stored.projection === dbManager.sessionProjectionKey) {
        return { sessionId: stored.session_id ?? "", messagesIndexed: 0, skipped: true };
      }
    }
    const session = parseSessionFile(filePath, dbManager.userMessageCustomTypes);
    if (!session) return null;
    const workspaceRoot = options.workspaceRoot ?? dbManager.workspaceRoot;
    if (workspaceRoot && !isPathInside(session.cwd, workspaceRoot)) {
      return { sessionId: session.id, messagesIndexed: 0, skipped: true, foreign: true };
    }
    return indexSession(dbManager, session, { path: filePath, ...metadata });
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

export async function indexSessionFromFileAsync(dbManager, filePath, options = {}) {
  return indexSessionFromFile(dbManager, filePath, options);
}

export function indexCurrentSession(dbManager, sessionManager) {
  const session = parseSessionManagerSnapshot(sessionManager, dbManager.userMessageCustomTypes);
  if (!session) return null;
  if (dbManager.workspaceRoot && !isPathInside(session.cwd, dbManager.workspaceRoot)) return null;
  return dbManager.withCorruptionRecovery(() => dbManager.transaction((db) => {
    db.prepare(`
      INSERT INTO sessions (id, cwd, started_at, ended_at, message_count)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET cwd = excluded.cwd
    `).run(session.id, session.cwd, session.startedAt, session.endedAt, session.messages.length);
    db.prepare("DELETE FROM messages WHERE session_id = ?").run(session.id);
    const insert = db.prepare(`
      INSERT OR IGNORE INTO messages (id, session_id, role, content, timestamp, tool_calls, custom_type)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    let added = 0;
    for (const msg of session.messages) {
      added += insert.run(
        msg.id, session.id, msg.role, truncateMessageContent(msg.content),
        msg.timestamp, msg.toolCalls ? JSON.stringify(msg.toolCalls) : null, msg.customType ?? null,
      ).changes;
    }
    db.prepare(`
      UPDATE sessions SET message_count = (SELECT COUNT(*) FROM messages WHERE session_id = sessions.id) WHERE id = ?
    `).run(session.id);
    return { sessionId: session.id, messagesIndexed: added, skipped: false };
  }));
}

export async function indexCurrentSessionAsync(dbManager, sessionManager) {
  return indexCurrentSession(dbManager, sessionManager);
}

export function indexLiveSession(dbManager, sessionManager) {
  const sessionFile = sessionManager.getSessionFile?.();
  if (sessionFile && fs.existsSync(sessionFile)) {
    const result = indexSessionFromFile(dbManager, sessionFile);
    if (result) return result;
  }
  return indexCurrentSession(dbManager, sessionManager);
}

export async function indexLiveSessionAsync(dbManager, sessionManager) {
  return indexLiveSession(dbManager, sessionManager);
}

function retentionCutoffMs(days) {
  if (!days || days <= 0) return undefined;
  return Date.now() - days * 24 * 60 * 60 * 1000;
}

export { retentionCutoffMs };

export function pruneOldSessions(dbManager, retentionDays) {
  const cutoff = retentionCutoffMs(retentionDays);
  if (!cutoff) return { sessionsRemoved: 0, messagesRemoved: 0 };
  const db = dbManager.getDb();
  const rows = db.prepare("SELECT path, session_id, mtime_ms FROM session_files WHERE mtime_ms < ?").all(cutoff);
  let sessionsRemoved = 0;
  let messagesRemoved = 0;
  for (const row of rows) {
    const msgCount = db.prepare("SELECT COUNT(*) as count FROM messages WHERE session_id = ?").get(row.session_id)?.count ?? 0;
    messagesRemoved += Number(msgCount);
    db.prepare("DELETE FROM messages WHERE session_id = ?").run(row.session_id);
    db.prepare("DELETE FROM session_files WHERE path = ?").run(row.path);
    const result = db.prepare("DELETE FROM sessions WHERE id = ?").run(row.session_id);
    sessionsRemoved += result.changes;
  }
  return { sessionsRemoved, messagesRemoved };
}

export function pruneSessionsOutsideWorkspace(dbManager, workspaceRoot = dbManager.workspaceRoot) {
  if (!workspaceRoot) return { sessionsRemoved: 0, messagesRemoved: 0 };
  const db = dbManager.getDb();
  const rows = db.prepare("SELECT id, cwd FROM sessions").all();
  let sessionsRemoved = 0;
  let messagesRemoved = 0;
  for (const row of rows) {
    if (isPathInside(row.cwd, workspaceRoot)) continue;
    const msgCount = db.prepare("SELECT COUNT(*) as count FROM messages WHERE session_id = ?").get(row.id)?.count ?? 0;
    messagesRemoved += Number(msgCount);
    db.prepare("DELETE FROM messages WHERE session_id = ?").run(row.id);
    db.prepare("DELETE FROM session_files WHERE session_id = ?").run(row.id);
    sessionsRemoved += db.prepare("DELETE FROM sessions WHERE id = ?").run(row.id).changes;
  }
  return { sessionsRemoved, messagesRemoved };
}

export function indexAllSessions(dbManager, sessionsDir, options = {}) {
  const result = {
    sessionsProcessed: 0,
    sessionsIndexed: 0,
    sessionsSkipped: 0,
    messagesIndexed: 0,
    errors: [],
    expiredSkipped: 0,
    nonSessionSkipped: 0,
    foreignSkipped: 0,
  };
  if (!fs.existsSync(sessionsDir)) return result;
  const files = getSessionFiles(sessionsDir, options.excludeDirs ?? [], false, options.workspaceRoot ?? dbManager.workspaceRoot);
  const cutoff = options.retentionCutoffMs;
  const limit = options.maxFilesToIndex ?? Infinity;
  let processed = 0;
  for (const file of files) {
    if (processed >= limit) break;
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    if (cutoff && stat.mtimeMs < cutoff) {
      result.expiredSkipped++;
      continue;
    }
    if (classifySessionFile(file) === "non-session") {
      result.nonSessionSkipped++;
      continue;
    }
    result.sessionsProcessed++;
    processed++;
    try {
      const indexed = indexSessionFromFile(dbManager, file, { force: options.force });
      if (indexed) {
        if (indexed.foreign) {
          result.foreignSkipped++;
        } else {
          if (indexed.skipped) result.sessionsSkipped++;
          else result.sessionsIndexed++;
          result.messagesIndexed += indexed.messagesIndexed;
        }
      }
    } catch (error) {
      result.errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (processed > 0) {
    try {
      dbManager.getDb().prepare("INSERT OR REPLACE INTO extension_metadata (key, value) VALUES (?, ?)").run(LAST_SESSION_BACKFILL_KEY, new Date().toISOString());
    } catch { /* ignore */ }
  }
  return result;
}

export async function indexAllSessionsAsync(dbManager, sessionsDir, retentionCutoff, excludeDirs, options = {}) {
  return indexAllSessions(dbManager, sessionsDir, {
    ...options,
    retentionCutoffMs: retentionCutoff,
    excludeDirs: excludeDirs ?? [],
  });
}

export function getSessionStats(dbManager) {
  const db = dbManager.getDb();
  const totalSessions = Number(db.prepare("SELECT COUNT(*) as count FROM sessions").get()?.count ?? 0);
  const totalMessages = Number(db.prepare("SELECT COUNT(*) as count FROM messages").get()?.count ?? 0);
  return { totalSessions, totalMessages };
}
