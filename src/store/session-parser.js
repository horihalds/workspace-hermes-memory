import * as fs from "node:fs";
import * as path from "node:path";
import { userMessageFromEntry } from "../types.js";

function extractTextContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    // thinking, tool_use and tool_result are deliberately excluded.
  }
  return parts.join("\n").trim();
}

function extractToolCalls(content) {
  if (!Array.isArray(content)) return undefined;
  const names = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block.type === "tool_use" || block.type === "toolCall") && typeof block.name === "string") {
      names.push(block.name);
    }
  }
  return names.length > 0 ? names : undefined;
}

export function parseMessageEntry(value, types = []) {
  if (!value || typeof value !== "object") return null;
  if (typeof value.id !== "string" || typeof value.timestamp !== "string") return null;
  let message;
  if (value.type === "message") message = value.message;
  else if (value.type === "custom_message") message = userMessageFromEntry(value, types);
  if (!message) return null;
  const role = message.role;
  if (role !== "user" && role !== "assistant" && role !== "system") return null;
  const content = extractTextContent(message.content);
  if (!content) return null;
  const parsed = {
    id: value.id,
    role,
    content,
    timestamp: value.timestamp,
    toolCalls: role === "assistant" ? extractToolCalls(message.content) : undefined,
  };
  if (value.type === "custom_message") parsed.customType = value.customType;
  return parsed;
}

export function parseSessionFile(filePath, types = []) {
  const raw = fs.readFileSync(filePath, "utf-8");
  let sessionId = null;
  let sessionCwd = null;
  let sessionTimestamp = null;
  const messages = [];
  let lineNo = 0;
  for (const line of raw.split(/\r?\n/)) {
    lineNo++;
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try { entry = JSON.parse(trimmed); } catch {
      // A corrupt/truncated trailing line is ignored; the rest of the file is usable.
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "session") {
      if (!sessionId && entry.id) sessionId = entry.id;
      if (!sessionCwd && entry.cwd) sessionCwd = entry.cwd;
      if (!sessionTimestamp && entry.timestamp) sessionTimestamp = entry.timestamp;
      continue;
    }
    // Some exports place the timestamp on the message rather than the entry.
    if (entry.type === "message" && typeof entry.timestamp !== "string" && entry.message && typeof entry.message.timestamp === "number") {
      entry.timestamp = new Date(entry.message.timestamp).toISOString();
    }
    const message = parseMessageEntry(entry, types);
    if (message) messages.push(message);
  }
  if (!sessionId || !sessionCwd || !sessionTimestamp) return null;
  return {
    id: sessionId,
    cwd: sessionCwd,
    startedAt: sessionTimestamp,
    endedAt: null,
    messages,
  };
}

export function parseSessionManagerSnapshot(sessionManager, types = []) {
  const header = sessionManager.getHeader?.();
  if (!header?.id || !header.cwd || !header.timestamp) return null;
  const entries = sessionManager.getEntries?.() ?? [];
  const messages = entries.map((entry) => parseMessageEntry(entry, types)).filter(Boolean);
  return {
    id: header.id,
    cwd: header.cwd,
    startedAt: header.timestamp,
    endedAt: null,
    messages,
  };
}

export function isSessionFile(filePath) {
  return classifySessionFile(filePath) === "session";
}

export function classifySessionFile(filePath) {
  const SNIFF_BYTES = 4096;
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(SNIFF_BYTES);
    const bytesRead = fs.readSync(fd, buf, 0, SNIFF_BYTES, 0);
    if (bytesRead === 0) return "non-session";
    const text = buf.subarray(0, bytesRead).toString("utf-8").replace(/^\uFEFF/, "");
    const newline = text.indexOf("\n");
    const firstLine = (newline === -1 ? text : text.slice(0, newline)).trim();
    if (!firstLine) return "non-session";
    let parsed;
    try { parsed = JSON.parse(firstLine); } catch { return "damaged"; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "non-session";
    if (parsed.type !== "session") return "non-session";
    return parsed.id && parsed.cwd && parsed.timestamp ? "session" : "damaged";
  } catch {
    return "damaged";
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

function matchesExcludePattern(name, patterns) {
  return patterns.some((pattern) => {
    const normalized = pattern.trim();
    if (!normalized.includes("*")) return normalized === name;
    const escaped = normalized.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
    return new RegExp(`^${escaped}$`).test(name);
  });
}

/**
 * Pi stores sessions under `<sessionsDir>/<encoded-cwd>/<session>.jsonl`.
 * The directory name is derived from the workspace path by stripping a leading
 * path separator, replacing `/`, `\\`, and `:` with `-`, and wrapping the
 * result in `--...--`. This module is the single source of truth for that
 * encoding; callers should use `encodeSessionDir` and
 * `sessionDirMatchesWorkspace` instead of recreating the transformation.
 *
 * The encoding is lossy because literal hyphens and separators both become `-`.
 * Prefix matching therefore errs on the side of scanning a candidate directory;
 * every indexed/anchored session is still verified against its recorded `cwd`.
 */
export function encodeSessionDir(cwd) {
  const resolvedCwd = path.resolve(cwd);
  return `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

export function sessionDirMatchesWorkspace(dirName, workspaceRoot) {
  if (!workspaceRoot) return true;
  const encodedRoot = encodeSessionDir(workspaceRoot);
  if (dirName === encodedRoot) return true;
  // Nested workspace paths append another encoded segment before the final `--`.
  const prefix = `${encodedRoot.slice(0, -2)}-`;
  return dirName.startsWith(prefix) && dirName.endsWith("--") && dirName.length > prefix.length + 1;
}

export function getSessionFiles(sessionsDir, excludeDirs = [], sessionOnly = false, workspaceRoot = null) {
  if (!fs.existsSync(sessionsDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(sessionsDir)) {
    const entryPath = path.join(sessionsDir, entry);
    let stat;
    try { stat = fs.statSync(entryPath); } catch { continue; }
    if (stat.isDirectory()) {
      if (matchesExcludePattern(entry, excludeDirs)) continue;
      if (!sessionDirMatchesWorkspace(entry, workspaceRoot)) continue;
      for (const f of fs.readdirSync(entryPath)) {
        if (f.endsWith(".jsonl")) out.push(path.join(entryPath, f));
      }
    } else if (stat.isFile() && entry.endsWith(".jsonl")) {
      out.push(entryPath);
    }
  }
  return sessionOnly ? out.filter(isSessionFile) : out;
}
