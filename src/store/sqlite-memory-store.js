/**
 * SQLite-backed memory mirror/search store.
 * Markdown remains source of truth; rows are reconciled by scope fingerprint.
 */
import { createHash } from "node:crypto";
import {
  buildFallbackFts5Query,
  buildNaturalLanguageFallbackQuery,
  collectLikeTerms,
  collectNaturalLanguageTerms,
  isFts5QueryError,
  normalizeFts5Query,
  normalizeNaturalLanguageFts5Query,
} from "./fts-query.js";
import { normalizeMemoryLookupText } from "./memory-lookup.js";
import { MDSYNC_METADATA_KEY_PREFIX } from "../constants.js";

export { isFts5QueryError };

const MEMORY_SELECT_COLUMNS = `
  id, project, target, category, content, failure_reason, tool_state, corrected_to, created, last_referenced
`;
const MEMORY_SELECT_COLUMNS_M = MEMORY_SELECT_COLUMNS
  .split(",")
  .filter((c) => c.trim())
  .map((c) => `m.${c.trim()}`)
  .join(", ");
const FAILURE_CATEGORY_SET = new Set(["failure", "correction", "insight", "preference", "convention", "tool-quirk"]);

function today() {
  return new Date().toISOString().split("T")[0];
}

function normalizeNullable(value) {
  if (value == null) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function mapRow(row) {
  return {
    id: row.id,
    project: row.project,
    target: row.target,
    category: row.category,
    content: row.content,
    failureReason: row.failure_reason,
    toolState: row.tool_state,
    correctedTo: row.corrected_to,
    created: row.created,
    lastReferenced: row.last_referenced,
  };
}

function minDate(a, b) { return a <= b ? a : b; }
function maxDate(a, b) { return a >= b ? a : b; }

function escapeLikePattern(text) {
  return text.replace(/[\\%_]/g, "\\$&");
}

function buildScopeConditions(params, target, project, category) {
  const conditions = [];
  if (target) {
    conditions.push("target = ?");
    params.push(target);
  }
  if (project !== undefined) {
    if (project === null) conditions.push("project IS NULL");
    else { conditions.push("project = ?"); params.push(project); }
  }
  if (category !== undefined) {
    if (category === null) conditions.push("category IS NULL");
    else { conditions.push("category = ?"); params.push(category); }
  }
  return conditions;
}

function buildSearchTargetConditions(params, target, tablePrefix) {
  const conditions = [];
  if (target === "project") {
    conditions.push(`${tablePrefix}.target = 'memory'`);
    conditions.push(`${tablePrefix}.project IS NOT NULL`);
  } else if (target) {
    conditions.push(`${tablePrefix}.target = ?`);
    params.push(target);
  }
  return conditions;
}

function getMemoryById(dbManager, id) {
  const row = dbManager.getDb().prepare(`SELECT ${MEMORY_SELECT_COLUMNS} FROM memories WHERE id = ?`).get(id);
  return row ? mapRow(row) : null;
}

function parseMetadataComment(raw) {
  const match = raw.match(/^(.*?)\s*<!--\s*created=([^,]+),\s*last=([^,>]+)(?:,\s*project64=([A-Za-z0-9_-]+))?\s*-->\s*$/s);
  if (match) {
    let project = null;
    if (match[4]) {
      try { project = Buffer.from(match[4], "base64url").toString("utf-8").trim() || null; } catch { /* ignore */ }
    }
    return { text: match[1].trim(), created: match[2].trim(), lastReferenced: match[3].trim(), project };
  }
  const stamp = today();
  return { text: raw.trim(), created: stamp, lastReferenced: stamp, project: null };
}

export function addMemory(dbManager, content, target = "memory", project = null, category = null, failureReason = null, toolState = null, correctedTo = null, created = today(), lastReferenced = created) {
  const db = dbManager.getDb();
  const result = db.prepare(`
    INSERT INTO memories (project, target, category, content, failure_reason, tool_state, corrected_to, created, last_referenced)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(project, target, category, content, failureReason, toolState, correctedTo, created, lastReferenced);
  return {
    id: Number(result.lastInsertRowid),
    project, target, category, content,
    failureReason, toolState, correctedTo, created, lastReferenced,
  };
}

export function formatFailureMemoryContent(content, options) {
  const parts = [`[${options.category}] ${content.trim()}`.trim()];
  if (options.failureReason) parts.push(`Failed: ${options.failureReason}`);
  if (options.toolState) parts.push(`Tool state: ${options.toolState}`);
  if (options.correctedTo) parts.push(`Corrected to: ${options.correctedTo}`);
  return parts.join(" — ");
}

export function parseMarkdownMemoryEntry(rawEntry, target, project = null) {
  const metadata = parseMetadataComment(rawEntry);
  const { text, created, lastReferenced } = metadata;
  const parsedProject = normalizeNullable(project ?? metadata.project);
  if (target !== "failure") {
    return { content: text, target, project: parsedProject, created, lastReferenced };
  }
  let category = null;
  let failureReason = null;
  let toolState = null;
  let correctedTo = null;
  const categoryMatch = text.match(/^\[([^\]]+)\]\s+/);
  if (categoryMatch && FAILURE_CATEGORY_SET.has(categoryMatch[1])) category = categoryMatch[1];
  const segments = text.split(" — ");
  for (const segment of segments.slice(1)) {
    if (segment.startsWith("Failed: ") && !failureReason) failureReason = segment.slice(8).trim() || null;
    else if (segment.startsWith("Tool state: ") && !toolState) toolState = segment.slice(12).trim() || null;
    else if (segment.startsWith("Corrected to: ") && !correctedTo) correctedTo = segment.slice(14).trim() || null;
  }
  return { content: text, target: "failure", project: parsedProject, category, failureReason, toolState, correctedTo, created, lastReferenced };
}

export function syncMemoryEntry(dbManager, input) {
  const db = dbManager.getDb();
  const content = input.content.trim();
  const project = normalizeNullable(input.project);
  const category = input.category ?? null;
  const failureReason = normalizeNullable(input.failureReason);
  const toolState = normalizeNullable(input.toolState);
  const correctedTo = normalizeNullable(input.correctedTo);
  const created = input.created?.trim() || today();
  const lastReferenced = input.lastReferenced?.trim() || created;
  const params = [];
  const conditions = buildScopeConditions(params, input.target, project, category);
  conditions.push("content = ?");
  params.push(content);
  const existing = db.prepare(`SELECT ${MEMORY_SELECT_COLUMNS} FROM memories WHERE ${conditions.join(" AND ")} ORDER BY id ASC LIMIT 1`).get(...params);
  if (!existing) {
    return { action: "inserted", entry: addMemory(dbManager, content, input.target, project, category, failureReason, toolState, correctedTo, created, lastReferenced) };
  }
  db.prepare(`
    UPDATE memories
    SET category = ?, failure_reason = ?, tool_state = ?, corrected_to = ?, created = ?, last_referenced = ?
    WHERE id = ?
  `).run(
    existing.category ?? category,
    existing.failure_reason ?? failureReason,
    existing.tool_state ?? toolState,
    existing.corrected_to ?? correctedTo,
    minDate(existing.created, created),
    maxDate(existing.last_referenced, lastReferenced),
    existing.id,
  );
  return { action: "existing", entry: getMemoryById(dbManager, existing.id) };
}

export function reconcileMarkdownMemoryScope(dbManager, rawEntries, target, project = null, options = {}) {
  const normalizedProject = normalizeNullable(project);
  const syncKey = MDSYNC_METADATA_KEY_PREFIX + JSON.stringify([target, normalizedProject]);
  const hash = createHash("sha256").update(JSON.stringify(rawEntries)).digest("hex");
  const force = options.force === true;
  const reconcile = () => {
    const db = dbManager.getDb();
    const stateRow = db.prepare("SELECT value FROM extension_metadata WHERE key = ?").get(syncKey);
    let state = null;
    try { state = stateRow ? JSON.parse(stateRow.value) : null; } catch { state = null; }
    if (!force && state && state.sha256 === hash) {
      const countParams = [];
      const countConditions = buildScopeConditions(countParams, target, normalizedProject);
      const countRow = db.prepare(`SELECT COUNT(*) as count FROM memories WHERE ${countConditions.join(" AND ")}`).get(...countParams);
      if (Number(countRow?.count ?? 0) === state.entryCount) return { inserted: 0, existing: state.entryCount, removed: 0 };
    }
    let inserted = 0;
    let existing = 0;
    let removed = 0;
    const desiredIdentities = new Set();
    for (const rawEntry of rawEntries) {
      const parsed = parseMarkdownMemoryEntry(rawEntry, target, normalizedProject);
      desiredIdentities.add(JSON.stringify([parsed.category ?? null, parsed.content.trim()]));
      const result = syncMemoryEntry(dbManager, parsed);
      if (result.action === "inserted") inserted++;
      else existing++;
    }
    const params = [];
    const conditions = buildScopeConditions(params, target, normalizedProject);
    const scopedRows = db.prepare(`SELECT id, content, category FROM memories WHERE ${conditions.join(" AND ")} ORDER BY id ASC`).all(...params);
    const retainedIdentities = new Set();
    const orphanIds = [];
    for (const row of scopedRows) {
      const identity = JSON.stringify([row.category ?? null, row.content.trim()]);
      if (!desiredIdentities.has(identity) || retainedIdentities.has(identity)) orphanIds.push(row.id);
      else retainedIdentities.add(identity);
    }
    if (orphanIds.length > 0) {
      const placeholders = orphanIds.map(() => "?").join(", ");
      removed = db.prepare(`DELETE FROM memories WHERE id IN (${placeholders})`).run(...orphanIds).changes;
    }
    if (desiredIdentities.size === 0) {
      if (state) db.prepare("DELETE FROM extension_metadata WHERE key = ?").run(syncKey);
    } else {
      db.prepare("INSERT OR REPLACE INTO extension_metadata (key, value) VALUES (?, ?)").run(syncKey, JSON.stringify({ sha256: hash, entryCount: desiredIdentities.size }));
    }
    return { inserted, existing, removed };
  };
  try {
    return dbManager.withCorruptionRecovery(() => dbManager.transaction(reconcile));
  } catch (error) {
    if (isFts5QueryError(error)) {
      return { inserted: 0, existing: 0, removed: 0, degraded: true, degradedReason: error instanceof Error ? error.message : String(error) };
    }
    throw error;
  }
}

export function reconcileMarkdownFailureScopes(dbManager, rawEntries, options = {}) {
  const entriesByProject = new Map();
  for (const rawEntry of rawEntries) {
    const project = parseMetadataComment(rawEntry).project;
    const list = entriesByProject.get(project) ?? [];
    list.push(rawEntry);
    entriesByProject.set(project, list);
  }
  const mirrored = dbManager.getDb().prepare("SELECT DISTINCT project FROM memories WHERE target = 'failure'").all();
  const projects = new Set([null, ...entriesByProject.keys(), ...mirrored.map(({ project }) => normalizeNullable(project))]);
  const total = { inserted: 0, existing: 0, removed: 0 };
  for (const project of projects) {
    const result = reconcileMarkdownMemoryScope(dbManager, entriesByProject.get(project) ?? [], "failure", project, options);
    total.inserted += result.inserted;
    total.existing += result.existing;
    total.removed += result.removed;
    if (result.degraded && !total.degraded) {
      total.degraded = true;
      total.degradedReason = result.degradedReason;
    }
  }
  return total;
}

export function replaceSyncedMemories(dbManager, oldText, updates) {
  const db = dbManager.getDb();
  const normalizedOldText = normalizeMemoryLookupText(oldText);
  if (!normalizedOldText) return { matched: 0, updated: 0, entries: [] };
  const params = [];
  const conditions = buildScopeConditions(params, updates.target, updates.project);
  conditions.push("content LIKE ? ESCAPE '\\'");
  params.push(`%${escapeLikePattern(normalizedOldText)}%`);
  const rows = db.prepare(`SELECT ${MEMORY_SELECT_COLUMNS} FROM memories WHERE ${conditions.join(" AND ")} ORDER BY id ASC`).all(...params);
  if (rows.length === 0) return { matched: 0, updated: 0, entries: [] };
  const nextLastReferenced = updates.lastReferenced?.trim() || today();
  for (const row of rows) {
    db.prepare(`
      UPDATE memories
      SET content = ?, category = ?, failure_reason = ?, tool_state = ?, corrected_to = ?, last_referenced = ?
      WHERE id = ?
    `).run(
      updates.content.trim(),
      updates.category === undefined ? row.category : updates.category,
      updates.failureReason === undefined ? row.failure_reason : normalizeNullable(updates.failureReason),
      updates.toolState === undefined ? row.tool_state : normalizeNullable(updates.toolState),
      updates.correctedTo === undefined ? row.corrected_to : normalizeNullable(updates.correctedTo),
      nextLastReferenced,
      row.id,
    );
  }
  return { matched: rows.length, updated: rows.length, entries: rows.map((r) => getMemoryById(dbManager, r.id)).filter(Boolean) };
}

export function removeSyncedMemories(dbManager, oldText, options) {
  const db = dbManager.getDb();
  const normalizedOldText = normalizeMemoryLookupText(oldText);
  if (!normalizedOldText) return { matched: 0, removed: 0 };
  const params = [];
  const conditions = buildScopeConditions(params, options.target, options.project);
  conditions.push("content LIKE ? ESCAPE '\\'");
  params.push(`%${escapeLikePattern(normalizedOldText)}%`);
  const ids = db.prepare(`SELECT id FROM memories WHERE ${conditions.join(" AND ")}`).all(...params);
  if (ids.length === 0) return { matched: 0, removed: 0 };
  const placeholders = ids.map(() => "?").join(", ");
  const result = db.prepare(`DELETE FROM memories WHERE id IN (${placeholders})`).run(...ids.map((r) => r.id));
  return { matched: ids.length, removed: result.changes };
}

export function removeExactSyncedMemories(dbManager, content, options) {
  const db = dbManager.getDb();
  const params = [];
  const conditions = buildScopeConditions(params, options.target, options.project);
  conditions.push("content = ?");
  params.push(content.trim());
  const ids = db.prepare(`SELECT id FROM memories WHERE ${conditions.join(" AND ")}`).all(...params);
  if (ids.length === 0) return { matched: 0, removed: 0 };
  const placeholders = ids.map(() => "?").join(", ");
  const result = db.prepare(`DELETE FROM memories WHERE id IN (${placeholders})`).run(...ids.map((r) => r.id));
  return { matched: ids.length, removed: result.changes };
}

function isShortCjkLiteralQuery(query) {
  const trimmed = query.trim();
  return [...trimmed].length <= 2 && /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u.test(trimmed);
}

export function searchMemories(dbManager, query, options = {}) {
  if (query.trim().length === 0) return [];
  const db = dbManager.getDb();
  const { project, target, category, limit = 10 } = options;
  const normalizedQuery = normalizeFts5Query(query);
  let ftsParseError = false;

  const applyFilters = (conditions, params, tablePrefix = "m") => {
    if (project !== undefined) {
      if (project === null) conditions.push(`${tablePrefix}.project IS NULL`);
      else { conditions.push(`${tablePrefix}.project = ?`); params.push(project); }
    }
    conditions.push(...buildSearchTargetConditions(params, target, tablePrefix));
    if (category) {
      conditions.push(`${tablePrefix}.category = ?`);
      params.push(category);
    }
  };

  const runSearch = (matchQuery) => {
    const conditions = ["memory_fts MATCH ?"];
    const params = [matchQuery];
    applyFilters(conditions, params);
    const sql = `
      SELECT ${MEMORY_SELECT_COLUMNS_M}, bm25(memory_fts) AS rank_score
      FROM memories m JOIN memory_fts ON memory_fts.rowid = m.id
      WHERE ${conditions.join(" AND ")}
      ORDER BY rank_score ASC, m.last_referenced DESC
      LIMIT ?
    `;
    try {
      return db.prepare(sql).all(...params, limit).map(mapRow);
    } catch (error) {
      if (isFts5QueryError(error)) {
        ftsParseError = true;
        return [];
      }
      throw error;
    }
  };

  const runLiteral = (terms) => {
    const literalTerms = terms.map((t) => t.trim()).filter(Boolean).slice(0, 32).map((t) => t.slice(0, 256));
    if (literalTerms.length === 0) return [];
    const conditions = [`(${literalTerms.map(() => "m.content LIKE ? ESCAPE '\\'").join(" OR ")})`];
    const params = literalTerms.map((t) => `%${escapeLikePattern(t)}%`);
    applyFilters(conditions, params);
    return db.prepare(`SELECT ${MEMORY_SELECT_COLUMNS_M} FROM memories m WHERE ${conditions.join(" AND ")} ORDER BY m.last_referenced DESC LIMIT ?`).all(...params, limit).map(mapRow);
  };

  if (normalizedQuery.length === 0) return runLiteral(collectLikeTerms(query));
  const exact = runSearch(normalizedQuery);
  if (exact.length > 0) return exact;
  if (isShortCjkLiteralQuery(query)) {
    const conditions = ["m.content LIKE ? ESCAPE '\\'"];
    const params = [`%${escapeLikePattern(query.trim())}%`];
    applyFilters(conditions, params);
    return db.prepare(`SELECT ${MEMORY_SELECT_COLUMNS_M} FROM memories m WHERE ${conditions.join(" AND ")} ORDER BY m.last_referenced DESC LIMIT ?`).all(...params, limit).map(mapRow);
  }
  if (ftsParseError) {
    const nlQuery = normalizeNaturalLanguageFts5Query(query);
    if (!nlQuery || nlQuery === normalizedQuery) return [];
    const nlResults = runSearch(nlQuery);
    if (nlResults.length > 0) return nlResults;
    const nlFallback = buildNaturalLanguageFallbackQuery(query);
    if (nlFallback && nlFallback !== nlQuery) return runSearch(nlFallback);
    return nlResults;
  }
  const fallback = buildFallbackFts5Query(query);
  if (!fallback || fallback === normalizedQuery) return exact;
  const broadened = runSearch(fallback);
  if (broadened.length > 0) return broadened;
  return runLiteral(collectNaturalLanguageTerms(query));
}

export function getMemories(dbManager, options = {}) {
  const db = dbManager.getDb();
  const { project, target, category } = options;
  const conditions = [];
  const params = [];
  if (project !== undefined) {
    if (project === null) conditions.push("project IS NULL");
    else { conditions.push("project = ?"); params.push(project); }
  }
  if (target) { conditions.push("target = ?"); params.push(target); }
  if (category) { conditions.push("category = ?"); params.push(category); }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  return db.prepare(`SELECT ${MEMORY_SELECT_COLUMNS} FROM memories ${where} ORDER BY last_referenced DESC`).all(...params).map(mapRow);
}

export function removeMemory(dbManager, id) {
  return dbManager.getDb().prepare("DELETE FROM memories WHERE id = ?").run(id).changes > 0;
}

export function getRecentFailures(dbManager, maxAgeDays = 7, project) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - maxAgeDays);
  const conditions = ["target = ?", "created >= ?"];
  const params = ["failure", cutoff.toISOString().split("T")[0]];
  if (project !== undefined) {
    if (project === null) conditions.push("project IS NULL");
    else { conditions.push("(project = ? OR project IS NULL)"); params.push(project); }
  }
  return dbManager.getDb().prepare(`
    SELECT ${MEMORY_SELECT_COLUMNS} FROM memories
    WHERE ${conditions.join(" AND ")} ORDER BY created DESC LIMIT 5
  `).all(...params).map(mapRow);
}

export function touchMemory(dbManager, id) {
  dbManager.getDb().prepare("UPDATE memories SET last_referenced = ? WHERE id = ?").run(today(), id);
}

export function recordSearchHits(dbManager, ids) {
  if (!ids || ids.length === 0) return;
  const placeholders = ids.map(() => "?").join(", ");
  dbManager.getDb().prepare(`UPDATE memories SET hit_count = hit_count + 1, last_hit_at = ? WHERE id IN (${placeholders})`).run(today(), ...ids);
}

export function getMemoryUsageSignals(dbManager, options) {
  const db = dbManager.getDb();
  const { target, project = null } = options;
  const conditions = ["target = ?"];
  const params = [target];
  if (project === null) conditions.push("project IS NULL");
  else { conditions.push("project = ?"); params.push(project); }
  const rows = db.prepare(`SELECT content, hit_count, last_hit_at FROM memories WHERE ${conditions.join(" AND ")}`).all(...params);
  const signals = new Map();
  for (const row of rows) {
    const hits = Number(row.hit_count ?? 0);
    if (hits > 0 && !signals.has(row.content)) {
      signals.set(row.content, { hits, lastHit: row.last_hit_at ?? null });
    }
  }
  return signals;
}

export function getMemoryStats(dbManager) {
  const db = dbManager.getDb();
  const total = Number(db.prepare("SELECT COUNT(*) as count FROM memories").get()?.count ?? 0);
  const byProject = db.prepare("SELECT project, COUNT(*) as count FROM memories GROUP BY project ORDER BY count DESC").all();
  const byTarget = db.prepare("SELECT target, COUNT(*) as count FROM memories GROUP BY target ORDER BY count DESC").all();
  return { total, byProject, byTarget };
}
