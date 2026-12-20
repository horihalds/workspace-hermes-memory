import * as path from "node:path";
import { searchSessions, getIndexedMessageCount } from "../store/session-search.js";
import { searchSessionAnchors } from "../store/session-anchor-search.js";
import { resolveSessionsDir } from "../paths.js";

const DEFAULT_SNIPPET_CHARS = 1200;
const MAX_SNIPPET_CHARS = 4000;
const MAX_OUTPUT_CHARS = 50 * 1024;

function truncateSnippet(text, maxChars) {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: `${text.slice(0, maxChars)}\n... (truncated, ${text.length} chars total — refine the query or increase snippetChars)`, truncated: true };
}

function capOutput(text) {
  if (text.length <= MAX_OUTPUT_CHARS) return { text, truncated: false };
  const suffix = `\n... (output truncated, ${text.length} chars total — refine the query or lower the result limit)`;
  return { text: `${text.slice(0, MAX_OUTPUT_CHARS - suffix.length)}${suffix}`, truncated: true };
}

export function registerSessionSearchTool(pi, dbManager, sessionSearchConfig = { variant: "legacy" }, options = {}) {
  if (sessionSearchConfig.variant === "anchors") {
    registerAnchorTool(pi, options.sessionsDir ?? resolveSessionsDir(), dbManager.userMessageCustomTypes, options);
    return;
  }
  registerLegacyTool(pi, dbManager, options);
}

function formatAnchorOutput(searchResult) {
  const lines = [`count: ${searchResult.ranges.length}`];
  if (searchResult.message) lines.push(`message: ${searchResult.message}`);
  if (searchResult.ranges.length > 0) {
    lines.push("anchors:");
    for (const range of searchResult.ranges) {
      const anchor = `${range.path}:${range.startLine}-${range.endLine}`;
      const reason = range.reason ? range.reason.replace(/\s+/g, " ").trim().slice(0, 180) : "";
      lines.push(reason ? `- ${anchor} — ${reason}` : `- ${anchor}`);
    }
  }
  return lines.join("\n");
}

function registerAnchorTool(pi, sessionsDir, userMessageCustomTypes, options = {}) {
  pi.registerTool({
    name: "session_search",
    label: "Session Search",
    description: `Search Pi session JSONL files in anchor mode using a Markdown request.
Supported scalar fields: from, to, cwd, limit. Supported list sections: all, any, exclude.
Returns compact JSONL line-range anchors as path:startLine-endLine.`,
    promptSnippet: "Search past session JSONL files for compact source anchors",
    promptGuidelines: [
      "Use session_search with markdown only in anchor mode.",
      "Request source anchors, not summaries or previews.",
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["markdown"],
      properties: {
        markdown: { type: "string", description: "Markdown request with optional from/to/cwd/limit fields and all/any/exclude lists." },
      },
    },
    async execute(_id, args, _signal, _onUpdate, ctx) {
      if (options.bindWorkspace && ctx?.cwd) await options.bindWorkspace(ctx.cwd);
      const markdown = args.markdown;
      if (!markdown || markdown.trim().length === 0) {
        const result = { success: false, message: "markdown is required" };
        return { content: [{ type: "text", text: result.message }], details: result };
      }
      const searchResult = searchSessionAnchors(markdown, {
        sessionsDir,
        userMessageCustomTypes,
        workspaceRoot: dbManager.workspaceRoot,
      });
      if (!searchResult.success) {
        const result = { success: false, message: searchResult.message ?? "Anchor session search failed." };
        return { content: [{ type: "text", text: result.message }], details: result };
      }
      const output = formatAnchorOutput(searchResult);
      return {
        content: [{ type: "text", text: output }],
        details: { success: true, count: searchResult.ranges.length, message: searchResult.message, output, ranges: searchResult.ranges },
      };
    },
  });
}

function registerLegacyTool(pi, dbManager, options = {}) {
  pi.registerTool({
    name: "session_search",
    label: "Session Search",
    description: `Search across past Pi coding sessions for relevant conversation context. Returns bounded conversation snippets with session dates from this workspace.`,
    promptSnippet: "Search past conversations for relevant context",
    promptGuidelines: [
      "Use session_search when the user asks about previous discussions or past work.",
      "Use session_search when you need context from earlier sessions.",
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", description: "Search query. Use natural language or specific terms." },
        role: { type: "string", enum: ["user", "assistant"], description: "Filter by message role (optional)." },
        limit: { type: "number", description: "Maximum results to return (default: 10, min: 1, max: 20)." },
        snippetChars: { type: "number", description: `Maximum characters per result snippet (default: ${DEFAULT_SNIPPET_CHARS}, max: ${MAX_SNIPPET_CHARS}).` },
      },
    },
    async execute(_id, args, _signal, _onUpdate, ctx) {
      if (options.bindWorkspace && ctx?.cwd) await options.bindWorkspace(ctx.cwd);
      const query = args.query;
      const requestedLimit = Number.isFinite(args.limit) ? Math.floor(args.limit) : 10;
      const limit = Math.min(Math.max(requestedLimit, 1), 20);
      const requestedSnippet = Number.isFinite(args.snippetChars) ? Math.floor(args.snippetChars) : DEFAULT_SNIPPET_CHARS;
      const snippetChars = Math.min(Math.max(requestedSnippet, 100), MAX_SNIPPET_CHARS);
      if (!query || query.trim().length === 0) {
        const result = { success: false, message: "query is required" };
        return { content: [{ type: "text", text: result.message }], details: result };
      }
      if (getIndexedMessageCount(dbManager) === 0) {
        const result = { success: false, message: "No sessions indexed yet. Run /memory-index-sessions to import past sessions." };
        return { content: [{ type: "text", text: result.message }], details: result };
      }
      const results = searchSessions(dbManager, query, { role: args.role, limit });
      if (results.length === 0) {
        const output = capOutput("No results found. Try a different search term or broader query.");
        return { content: [{ type: "text", text: output.text }], details: { success: true, count: 0, message: output.text } };
      }
      const blocks = [`Found ${results.length} results for "${query}":`];
      let truncatedCount = 0;
      for (const r of results) {
        const date = new Date(r.timestamp).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
        const snippet = truncateSnippet(r.snippet, snippetChars);
        if (snippet.truncated) truncatedCount++;
        blocks.push(["---", `📅 ${date} | ${r.role === "user" ? "👤 User" : "🤖 Assistant"}`, snippet.text].join("\n"));
      }
      const output = capOutput(blocks.join("\n\n").trim());
      return {
        content: [{ type: "text", text: output.text }],
        details: { success: true, count: results.length, truncatedCount, snippetChars, outputChars: output.text.length, outputTruncated: output.truncated },
      };
    },
  });
}
