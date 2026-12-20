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
  const project = sessionCwd.split(/[\\/]/).filter(Boolean).pop() ?? sessionCwd;
  return {
    id: sessionId,
    project,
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
    project: header.cwd.split(/[\\/]/).filter(Boolean).pop() ?? header.cwd,
    cwd: header.cwd,
    startedAt: header.timestamp,
    endedAt: null,
    messages,
  };
}

export function isSessionFile(filePath) {
  const SNIFF_BYTES = 4096;
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(SNIFF_BYTES);
    const bytesRead = fs.readSync(fd, buf, 0, SNIFF_BYTES, 0);
    if (bytesRead === 0) return false;
    const text = buf.subarray(0, bytesRead).toString("utf-8").replace(/^\uFEFF/, "");
    const newline = text.indexOf("\n");
    const firstLine = (newline === -1 ? text : text.slice(0, newline)).trim();
    if (!firstLine) return false;
    try {
      const entry = JSON.parse(firstLine);
      return entry !== null && typeof entry === "object" && entry.type === "session";
    } catch {
      return newline === -1;
    }
  } catch {
    return true;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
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

export function getSessionFiles(sessionsDir, projectDir, excludeDirs = [], sessionOnly = false) {
  const collect = (dir, recursive) => {
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(dir)) {
      const entryPath = path.join(dir, entry);
      let stat;
      try { stat = fs.statSync(entryPath); } catch { continue; }
      if (stat.isDirectory()) {
        if (recursive && matchesExcludePattern(entry, excludeDirs)) continue;
        if (recursive) {
          for (const f of fs.readdirSync(entryPath)) {
            if (f.endsWith(".jsonl")) out.push(path.join(entryPath, f));
          }
        }
      } else if (stat.isFile() && entry.endsWith(".jsonl")) {
        out.push(entryPath);
      }
    }
    return out;
  };
  const files = projectDir ? collect(path.join(sessionsDir, projectDir), false) : collect(sessionsDir, true);
  return sessionOnly ? files.filter(isSessionFile) : files;
}

export function decodeProjectDir(dirName) {
  const cleaned = dirName.replace(/^-+|-+$/g, "");
  const segments = cleaned.split("-");
  return segments[segments.length - 1] ?? cleaned;
}
