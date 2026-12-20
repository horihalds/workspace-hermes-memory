import { MEMORY_TOOL_DESCRIPTION, MEMORY_WRITE_TOOL_NAMES } from "../constants.js";
import { normalizeMemoryLookupText } from "../store/memory-lookup.js";
import {
  reconcileMarkdownFailureScopes,
  reconcileMarkdownMemoryScope,
  removeExactSyncedMemories,
} from "../store/sqlite-memory-store.js";

function matchingMutationTargets(oldText, store) {
  const lookup = normalizeMemoryLookupText(oldText);
  if (!lookup) return [];
  const targets = [];
  if (store.getMemoryEntries().some((entry) => entry.includes(lookup))) targets.push("memory");
  if (store.getUserEntries().some((entry) => entry.includes(lookup))) targets.push("user");
  if (store.getAllFailureEntries().some((entry) => entry.includes(lookup))) targets.push("failure");
  return targets;
}

function addWrongTargetHint(result, rawTarget, oldText, store) {
  if (result.success || !result.error?.startsWith("No entry matched")) return result;
  const alternatives = matchingMutationTargets(oldText, store).filter((target) => target !== rawTarget);
  if (alternatives.length === 0) return result;
  const quoted = alternatives.map((target) => `"${target}"`).join(", ");
  const noun = alternatives.length === 1 ? "target" : "targets";
  return {
    ...result,
    error: `No match in target "${rawTarget}"; matching entry found in ${noun} ${quoted}. Retry with the displayed target.`,
    matching_targets: alternatives,
  };
}

function attachObserver(store, dbManager) {
  if (!store || store.mutationObserver) return;
  store.setMutationObserver((target, entries) => {
    if (!dbManager) return undefined;
    try {
      if (target === "failure") {
        reconcileMarkdownFailureScopes(dbManager, entries, { force: false });
      } else {
        reconcileMarkdownMemoryScope(dbManager, entries, target, { force: false });
      }
      return undefined;
    } catch (error) {
      return `Saved to Markdown, but SQLite search reconciliation failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  });
}

function formatResult(result) {
  const evictedEntries = result.evicted_entries ?? [];
  if (result.success && evictedEntries.length > 0) {
    const lines = [
      result.message ?? `Memory updated. Rotated ${evictedEntries.length} older entries to stay within the limit.`,
      "",
      "Rotated active memory entries:",
      "",
    ];
    evictedEntries.forEach((entry, index) => {
      lines.push(`${index + 1}. ${entry}`, "");
    });
    lines.push("If one of these entries should stay active, add it again.");
    if (result.usage) lines.push(`Usage: ${result.usage}`);
    return lines.join("\n").trim();
  }
  return JSON.stringify(result);
}

export function registerMemoryTool(pi, store, dbManager = null, bindWorkspace = null) {
  attachObserver(store, dbManager);

  if (typeof pi.on === "function") {
    pi.on("tool_result", (event) => {
      if (!event?.toolName?.startsWith("memory_")) return;
      const details = event.details;
      if (details?.success === false) return { isError: true };
    });
  }

  const executeAction = async (action, params, signal) => {
    const rawTarget = params.target;
    const target = rawTarget;
    let result;
    switch (action) {
      case "add": {
        if (!params.content) throw new Error("Content is required for 'add' action.");
        if (target === "failure") {
          result = await store.addFailure(params.content, {
            category: params.category ?? "failure",
            failureReason: params.failure_reason,
          });
        } else {
          result = await store.add(target, params.content, signal);
          if (result.success && result.evicted_entries?.length && dbManager) {
            for (const entry of result.evicted_entries) {
              try {
                removeExactSyncedMemories(dbManager, entry, { target });
              } catch { /* best effort */ }
            }
          }
        }
        break;
      }
      case "replace":
        if (!params.old_text) throw new Error("old_text is required for 'replace' action.");
        if (!params.content) throw new Error("content is required for 'replace' action.");
        result = await store.replace(target, params.old_text, params.content, signal);
        break;
      case "remove":
        if (!params.old_text) throw new Error("old_text is required for 'remove' action.");
        result = await store.remove(target, params.old_text, signal);
        break;
      default:
        throw new Error(`Unknown memory action '${action}'.`);
    }
    if (action !== "add" && params.old_text) {
      result = addWrongTargetHint(result, rawTarget, params.old_text, store);
    }
    return {
      content: [{ type: "text", text: formatResult(result) }],
      details: result,
    };
  };

  const targetSchema = {
    type: "string",
    enum: ["memory", "user", "failure"],
    description: "Memory scope: workspace notes, user profile, or categorized failures/lessons.",
  };
  const categorySchema = {
    type: "string",
    enum: ["failure", "correction", "insight", "preference", "convention", "tool-quirk"],
    description: "Category for failure memories.",
  };

  const registerActionTool = (action, name, label, description, parameters) => {
    pi.registerTool({
      name,
      label,
      description: `${MEMORY_TOOL_DESCRIPTION}\n\n${description}`,
      promptSnippet: `${label}: persistent workspace memory that survives across sessions`,
      promptGuidelines: [
        "Use this tool proactively when the user corrects you, shares a preference, or reveals durable environment or workspace facts.",
        "Do not use memory tools for temporary task state, TODO items, or session progress.",
      ],
      parameters,
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        if (bindWorkspace && ctx?.cwd) await bindWorkspace(ctx.cwd);
        return executeAction(action, params, signal);
      },
    });
  };

  registerActionTool("add", MEMORY_WRITE_TOOL_NAMES[0], "Memory Add", "Add one durable entry. The target and content fields are required.", {
    type: "object",
    additionalProperties: false,
    required: ["target", "content"],
    properties: {
      target: targetSchema,
      content: { type: "string", description: "Entry content to save." },
      category: categorySchema,
      failure_reason: { type: "string", description: "Why a failure occurred." },
    },
  });
  registerActionTool("replace", MEMORY_WRITE_TOOL_NAMES[1], "Memory Replace", "Replace one existing entry. The target, old_text, and content fields are required.", {
    type: "object",
    additionalProperties: false,
    required: ["target", "old_text", "content"],
    properties: {
      target: targetSchema,
      old_text: { type: "string", description: "Substring identifying the entry to replace." },
      content: { type: "string", description: "Replacement entry content." },
    },
  });
  registerActionTool("remove", MEMORY_WRITE_TOOL_NAMES[2], "Memory Remove", "Remove one existing entry. The target and old_text fields are required.", {
    type: "object",
    additionalProperties: false,
    required: ["target", "old_text"],
    properties: {
      target: targetSchema,
      old_text: { type: "string", description: "Substring identifying the entry to remove." },
    },
  });
}
