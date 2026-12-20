import { searchMemories, getMemoryStats, recordSearchHits } from "../store/sqlite-memory-store.js";

function mutationTarget(entry) {
  return entry.target === "memory" && entry.project ? "project" : entry.target;
}

function scopeLabel(project) {
  return project ? `project:${encodeURIComponent(project)}` : "global";
}

export function registerMemorySearchTool(pi, dbManager, options = {}) {
  pi.registerTool({
    name: "memory_search",
    label: "Memory Search",
    description: `Search extended memory store for relevant entries. Returns matching memory entries with their mutation target, scope, and dates. The displayed target is the value required by memory_replace and memory_remove.`,
    promptSnippet: "Search extended memory store (unlimited capacity)",
    promptGuidelines: [
      "Use memory_search when you need context beyond what is in the system prompt.",
      "Use memory_search to find project-specific memories or user preferences.",
      "Use memory_search with category filter to find specific types of memories.",
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", description: "Search query. Use natural language or specific terms." },
        project: { type: "string", description: "Filter by project name. Pass null for global memories only." },
        target: { type: "string", enum: ["memory", "user", "failure", "project"], description: "Filter by target type." },
        category: { type: "string", enum: ["failure", "correction", "insight", "preference", "convention", "tool-quirk"], description: "Filter by memory category." },
        limit: { type: "number", description: "Maximum results to return (default: 10, max: 20)." },
      },
    },
    async execute(_id, args) {
      const query = args.query;
      const project = args.project === null ? null : args.project;
      const target = args.target;
      const category = args.category;
      const limit = Math.min(Math.max(1, Math.floor(args.limit || 10)), 20);
      if (!query || query.trim().length === 0) {
        const result = { success: false, message: "query is required" };
        return { content: [{ type: "text", text: result.message }], details: result };
      }
      const stats = getMemoryStats(dbManager);
      if (stats.total === 0) {
        const result = { success: false, message: "No memories in extended store yet. Use memory_add to store memories." };
        return { content: [{ type: "text", text: result.message }], details: result };
      }
      const results = searchMemories(dbManager, query, { project, target, category, limit });
      if (results.length === 0) {
        const result = { success: true, count: 0, message: `No memories found matching "${query}". Try a different search term or broader query.` };
        return { content: [{ type: "text", text: result.message }], details: result };
      }
      if (options.usageTrackingEnabled !== false) {
        try { recordSearchHits(dbManager, results.map((entry) => entry.id)); } catch { /* never break reads */ }
      }
      let output = `Found ${results.length} memories matching "${query}":\n\n`;
      for (const entry of results) {
        const mutationTargetValue = mutationTarget(entry);
        const projectLabel = `scope=${scopeLabel(entry.project)}`;
        const mutationTargetLabel = `[target=${mutationTargetValue}]`;
        const targetLabel = entry.target === "user" ? "👤" : entry.target === "failure" ? "⚠️" : "🧠";
        const categoryLabel = entry.category ? ` [${entry.category}]` : "";
        output += `${targetLabel} ${projectLabel} ${mutationTargetLabel}${categoryLabel} ${entry.content}\n`;
        output += `   Created: ${entry.created} | Last used: ${entry.lastReferenced}\n\n`;
      }
      const text = output.trim();
      return { content: [{ type: "text", text }], details: { success: true, count: results.length, output: text } };
    },
  });
}
