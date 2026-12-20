import {
  buildFallbackFts5Query,
  buildNaturalLanguageFallbackQuery,
  collectLikeTerms,
  hasExplicitFts5Operator,
  isFts5QueryError,
  normalizeFts5Query,
  normalizeNaturalLanguageFts5Query,
} from "./fts-query.js";

function escapeLikePattern(text) {
  return text.replace(/[\\%_]/g, "\\$&");
}

function mapRows(rows) {
  return rows.map((row) => ({
    sessionId: row.session_id,
    project: row.project,
    role: row.role,
    content: row.content,
    timestamp: row.timestamp,
    snippet: row.snippet,
  }));
}

export function searchSessions(dbManager, query, options = {}) {
  if (query.trim().length === 0) return [];
  const db = dbManager.getDb();
  const { limit = 10, project, role, since } = options;
  let ftsParseError = false;

  const executeSearch = (match) => {
    const conditions = [];
    const params = [];
    if (match.type === "fts") {
      conditions.push("m.rowid IN (SELECT rowid FROM message_fts WHERE message_fts MATCH ?)");
      params.push(match.query);
    } else {
      if (match.terms.length === 0) return [];
      conditions.push(`(${match.terms.map(() => "m.content LIKE ? ESCAPE '\\'").join(" OR ")})`);
      for (const term of match.terms) params.push(`%${escapeLikePattern(term)}%`);
    }
    if (project) { conditions.push("s.project = ?"); params.push(project); }
    if (role) { conditions.push("m.role = ?"); params.push(role); }
    if (since) { conditions.push("m.timestamp >= ?"); params.push(since); }
    const sql = `
      SELECT m.session_id, s.project, m.role, m.content, m.timestamp, m.content as snippet
      FROM messages m JOIN sessions s ON s.id = m.session_id
      WHERE ${conditions.join(" AND ")}
      ORDER BY m.timestamp DESC
      LIMIT ?
    `;
    try {
      return mapRows(db.prepare(sql).all(...params, limit));
    } catch (error) {
      if (match.type === "fts" && isFts5QueryError(error)) {
        ftsParseError = true;
        return [];
      }
      throw error;
    }
  };

  const normalizedQuery = normalizeFts5Query(query);
  if (normalizedQuery.length === 0) return executeSearch({ type: "like", terms: collectLikeTerms(query) });

  const exact = executeSearch({ type: "fts", query: normalizedQuery });
  if (exact.length > 0) return exact;

  if (hasExplicitFts5Operator(query)) {
    if (!ftsParseError) return exact;
    const nlQuery = normalizeNaturalLanguageFts5Query(query);
    if (nlQuery && nlQuery !== normalizedQuery) {
      const nl = executeSearch({ type: "fts", query: nlQuery });
      if (nl.length > 0) return nl;
      const fallback = buildNaturalLanguageFallbackQuery(query);
      if (fallback && fallback !== nlQuery) {
        const fb = executeSearch({ type: "fts", query: fallback });
        if (fb.length > 0) return fb;
      }
    }
    return executeSearch({ type: "like", terms: collectLikeTerms(query) });
  }

  const fallbackQuery = buildFallbackFts5Query(query);
  if (fallbackQuery && fallbackQuery !== normalizedQuery) {
    const broadened = executeSearch({ type: "fts", query: fallbackQuery });
    if (broadened.length > 0) return broadened;
  }
  return executeSearch({ type: "like", terms: collectLikeTerms(query) });
}

export function getIndexedMessageCount(dbManager) {
  return Number(dbManager.getDb().prepare("SELECT COUNT(*) as count FROM messages").get()?.count ?? 0);
}
