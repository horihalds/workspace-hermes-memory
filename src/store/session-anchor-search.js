import * as fs from "node:fs";
import * as path from "node:path";
import { getMessageText, userMessageFromEntry } from "../types.js";
import { isPathInside } from "../paths.js";
import { sessionDirMatchesWorkspace } from "./session-parser.js";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const DEFAULT_MAX_FILES = 5000;
const DEFAULT_MAX_LINES = 500000;
const LIST_FIELDS = new Set(["all", "any", "exclude"]);
const VALUE_FIELDS = new Set(["from", "to", "cwd", "limit"]);

function parseDateTime(value, boundary) {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const date = boundary === "from"
      ? new Date(year, month - 1, day, 0, 0, 0, 0)
      : new Date(year, month - 1, day, 23, 59, 59, 999);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
    return date;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseMarkdownRequest(markdown) {
  if (!markdown || markdown.trim().length === 0) return { success: false, message: "markdown is required" };
  const fields = new Map();
  const lists = { all: [], any: [], exclude: [] };
  const seen = new Set();
  let currentList = null;
  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const fieldMatch = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(trimmed);
    if (fieldMatch) {
      const field = fieldMatch[1];
      const value = fieldMatch[2];
      if (!VALUE_FIELDS.has(field) && !LIST_FIELDS.has(field)) {
        return { success: false, message: `Invalid field '${field}'. Supported fields: from, to, cwd, limit, all, any, exclude.` };
      }
      if (seen.has(field)) return { success: false, message: `Duplicate field '${field}'. Keep one value.` };
      seen.add(field);
      if (LIST_FIELDS.has(field)) {
        if (value.trim().length > 0) return { success: false, message: `Invalid list section '${field}'. Use '${field}:' followed by '- item' lines.` };
        currentList = field;
      } else {
        fields.set(field, value.trim());
        currentList = null;
      }
      continue;
    }
    const listMatch = /^-\s+(.*)$/.exec(trimmed);
    if (listMatch && currentList) {
      const term = listMatch[1].trim();
      if (!term) return { success: false, message: `Empty term in '${currentList}'. Remove it or provide text.` };
      lists[currentList].push(term);
      continue;
    }
    if (listMatch) return { success: false, message: "List item found outside all, any, or exclude section." };
    return { success: false, message: `Invalid markdown line: ${trimmed}` };
  }

  const limitValue = fields.get("limit");
  let limit = DEFAULT_LIMIT;
  if (limitValue !== undefined) {
    if (!/^\d+$/.test(limitValue)) return { success: false, message: "Invalid limit. Use a positive integer." };
    const parsedLimit = Number(limitValue);
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit <= 0) return { success: false, message: "Invalid limit. Use a positive integer." };
    limit = Math.min(parsedLimit, MAX_LIMIT);
  }

  const fromValue = fields.get("from");
  const toValue = fields.get("to");
  const from = fromValue === undefined ? undefined : parseDateTime(fromValue, "from");
  if (from === null) return { success: false, message: "Invalid from. Use YYYY-MM-DD or an ISO timestamp." };
  const to = toValue === undefined ? undefined : parseDateTime(toValue, "to");
  if (to === null) return { success: false, message: "Invalid to. Use YYYY-MM-DD or an ISO timestamp." };
  if (from && to && from.getTime() > to.getTime()) {
    return { success: false, message: "Invalid time window. 'from' must be before or equal to 'to'." };
  }
  const cwd = fields.get("cwd");
  if (fields.has("cwd") && (!cwd || cwd.trim().length === 0)) {
    return { success: false, message: "Invalid cwd. Provide a non-empty path." };
  }
  const hasTimeConstraint = Boolean(from || to);
  const hasCwdConstraint = Boolean(cwd);
  const hasTextConstraint = lists.all.length > 0 || lists.any.length > 0;
  if (!hasTimeConstraint && !hasCwdConstraint && !hasTextConstraint) {
    return { success: false, message: "Request needs at least one constraint: provide from/to, cwd, all, or any." };
  }
  return {
    success: true,
    request: { from, to, cwd, limit, all: lists.all, any: lists.any, exclude: lists.exclude, hasTimeConstraint, hasTextConstraint },
  };
}

function findJsonlFiles(dir, workspaceRoot = null) {
  const files = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return files; }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!sessionDirMatchesWorkspace(entry.name, workspaceRoot)) continue;
      files.push(...findJsonlFiles(fullPath, null));
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(fullPath);
  }
  return files;
}

function getField(event, key) {
  if (event && typeof event === "object") {
    if (typeof event[key] === "string") return event[key];
    if (event.message && typeof event.message[key] === "string") return event.message[key];
  }
  return undefined;
}

function textualizeEvent(event) {
  if (!event || typeof event !== "object") return "";
  if (event.type === "message" || event.type === "custom_message") {
    const text = getMessageText(event.message ?? event, Infinity);
    if (text) return text;
  }
  try { return JSON.stringify(event); } catch { return ""; }
}

function matchesTerms(text, request) {
  const lower = text.toLowerCase();
  for (const term of request.all) if (!lower.includes(term.toLowerCase())) return false;
  if (request.any.length > 0 && !request.any.some((term) => lower.includes(term.toLowerCase()))) return false;
  if (request.exclude.length > 0 && request.exclude.some((term) => lower.includes(term.toLowerCase()))) return false;
  return true;
}

export function searchSessionAnchors(markdown, options = {}) {
  const parsed = parseMarkdownRequest(markdown);
  if (!parsed.success) return { success: false, ranges: [], message: parsed.message };
  if (!options.sessionsDir) return { success: false, ranges: [], message: "sessionsDir is required" };
  if (!fs.existsSync(options.sessionsDir)) return { success: false, ranges: [], message: `sessionsDir does not exist: ${options.sessionsDir}` };

  const files = findJsonlFiles(options.sessionsDir, options.workspaceRoot ?? null).sort();
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  if (files.length > maxFiles) {
    return { success: false, ranges: [], message: `Request too broad: ${files.length} session files exceed the configured scan cap of ${maxFiles}. Add from/to, cwd, all, or any constraints.` };
  }

  const request = parsed.request;
  const ranges = [];
  let scanned = 0;

  files: for (const file of files) {
    if (ranges.length >= request.limit * 4) break;
    let text;
    try { text = fs.readFileSync(file, "utf-8"); } catch { continue; }
    const lines = text.split(/\r?\n/);
    let sessionId;
    let currentCwd;
    let pending = null;

    const flush = () => {
      if (!pending) return;
      ranges.push({
        path: file,
        startLine: pending.startLine,
        endLine: pending.endLine,
        sessionId: pending.sessionId,
        cwd: pending.cwd,
        startTime: pending.startTime,
        endTime: pending.endTime,
        reason: pending.reason,
        text: pending.text,
      });
      pending = null;
    };

    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      if (!line.trim()) continue;
      scanned++;
      if (scanned > maxLines) {
        return { success: false, ranges: [], message: `Request too broad: scanned ${scanned} session lines, exceeding the configured scan cap of ${maxLines}. Add from/to, cwd, all, or any constraints.` };
      }
      let event;
      try { event = JSON.parse(line); } catch {
        return { success: false, ranges: [], message: `Invalid JSON in ${file}:${index + 1}` };
      }
      const eventSessionId = getField(event, "id") ?? sessionId;
      if (event?.type === "session" && event.id) sessionId = event.id;
      else if (eventSessionId) sessionId = eventSessionId;
      const cwd = getField(event, "cwd") ?? currentCwd;
      if (cwd) currentCwd = cwd;
      if (options.workspaceRoot && cwd && !isPathInside(cwd, options.workspaceRoot)) {
        if (event?.type === "session") continue files;
        continue;
      }
      if (request.cwd && cwd !== request.cwd) continue;

      const timestamp = getField(event, "timestamp");
      const timestampMs = timestamp ? Date.parse(timestamp) : NaN;
      if (request.hasTimeConstraint) {
        if (Number.isNaN(timestampMs)) continue;
        if (request.from && timestampMs < request.from.getTime()) continue;
        if (request.to && timestampMs > request.to.getTime()) continue;
      }

      let content = "";
      const projected = userMessageFromEntry(event, options.userMessageCustomTypes);
      if (projected) content = getMessageText(projected, Infinity) ?? "";
      else if (event?.type === "message") content = getMessageText(event.message, Infinity) ?? "";
      else content = textualizeEvent(event);

      if (!content) continue;
      if (!matchesTerms(content, request)) { flush(); continue; }
      const reasonParts = [];
      if (request.all.length) reasonParts.push(`matches ${request.all.join(", ")}`);
      if (request.any.length) reasonParts.push(`matches ${request.any.join(" or ")}`);
      const reason = reasonParts.length ? `${reasonParts.join(" and ")} in this session range` : "matches request constraints";
      const lineNumber = index + 1;
      if (pending && pending.endLine === lineNumber - 1) {
        pending.endLine = lineNumber;
        pending.endTime = timestamp ?? pending.endTime;
        pending.text += "\n" + content;
      } else {
        flush();
        pending = {
          startLine: lineNumber,
          endLine: lineNumber,
          sessionId,
          cwd,
          startTime: timestamp,
          endTime: timestamp,
          reason,
          text: content,
        };
      }
    }
    flush();
  }

  const sorted = ranges.sort((a, b) => {
    const byTime = (a.startTime ?? "").localeCompare(b.startTime ?? "");
    if (byTime !== 0) return byTime;
    const byPath = a.path.localeCompare(b.path);
    if (byPath !== 0) return byPath;
    return a.startLine - b.startLine;
  });
  const limited = sorted.slice(0, request.limit).map(({ text: _text, ...range }) => range);
  return {
    success: true,
    ranges: limited,
    message: limited.length === 0 ? "No matching session anchors found." : undefined,
  };
}
