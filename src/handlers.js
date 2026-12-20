import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  buildMemoryTargetRoutingGuidance,
  COMBINED_REVIEW_PROMPT,
  CORRECTION_STRONG_PATTERNS,
  CORRECTION_WEAK_PATTERNS,
  CORRECTION_NEGATIVE_PATTERNS,
  CORRECTION_DIRECTIVE_WORDS,
  CORRECTION_SAVE_PROMPT,
  DIRECT_REVIEW_SYSTEM_PROMPT,
  DIRECT_FLUSH_SYSTEM_PROMPT,
  DIRECT_CONSOLIDATION_SYSTEM_PROMPT,
  DIRECT_CORRECTION_SYSTEM_PROMPT,
  CONSOLIDATION_PROMPT,
  DEFAULT_CONSOLIDATION_TIMEOUT_MS,
  DEFAULT_CONSOLIDATION_CHUNK_CHARS,
  DEFAULT_FLUSH_COMPACT_TIMEOUT_MS,
  DEFAULT_FLUSH_SHUTDOWN_TIMEOUT_MS,
  FLUSH_PROMPT,
  INTERVIEW_PROMPT,
  STANDING_MAX_CHARS,
  STANDING_MAX_ENTRIES,
  ENTRY_DELIMITER,
  MEMORY_FILE,
} from "./constants.js";
import { projectUserMessage, getMessageText } from "./types.js";
import {
  applyReviewOperations,
  cleanChildStderr,
  formatConversationParts,
  resolveChildPiModel,
  resolveReviewCompletionTimeoutMs,
  runDirectMemoryCompletion,
  runSubprocessPrompt,
  usesDirectTransport,
} from "./llm.js";
import { scanContent } from "./store/content-scanner.js";
import { resolveMemoryPolicyPrompt } from "./prompt-context.js";
import { getMemoryUsageSignals } from "./store/sqlite-memory-store.js";
import { indexAllSessionsAsync, getSessionStats, retentionCutoffMs } from "./store/session-indexer.js";
import { syncMarkdownMemoriesToSqlite } from "./maintenance.js";
import { resolveProjectsRoot, resolveSessionsDir, resolveWorkspaceMemoryDir } from "./paths.js";
import { detectProject } from "./project.js";

function resolveRef(ref) {
  return typeof ref === "function" ? ref() : ref;
}

function resolveName(ref) {
  const value = resolveRef(ref);
  return value?.trim() || null;
}

function notify(ctx, message, level = "info") {
  try { ctx?.ui?.notify?.(message, level); } catch { /* stale context */ }
}

function getBranch(ctx) {
  try { return ctx?.sessionManager?.getBranch?.() ?? []; } catch { return []; }
}

function extractExistingFailures(entries) {
  const selected = [];
  let remaining = 2000;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || scanContent(entry)) continue;
    const len = entry.length + (selected.length ? ENTRY_DELIMITER.length : 0);
    if (len > remaining) continue;
    selected.push(entry);
    remaining -= len;
  }
  return selected.join(ENTRY_DELIMITER);
}

function reviewPromptInput(store, projectStore, projectName, parts, failureEntries = []) {
  return {
    parts,
    currentMemory: store.getMemoryEntries().join(ENTRY_DELIMITER),
    currentUser: store.getUserEntries().join(ENTRY_DELIMITER),
    currentProject: projectStore ? projectStore.getMemoryEntries().join(ENTRY_DELIMITER) : null,
    currentFailures: extractExistingFailures(failureEntries),
  };
}

function buildDirectUserPrompt(input) {
  const sections = [
    "--- Current Memory ---", input.currentMemory || "(empty)",
    "", "--- Current User Profile ---", input.currentUser || "(empty)",
  ];
  if (input.currentProject !== null) sections.push("", "--- Current Project Memory ---", input.currentProject || "(empty)");
  if (input.currentFailures) sections.push("", "--- Existing Failure Memories ---", `<memory-context>\n${input.currentFailures}\n</memory-context>`);
  sections.push("", "--- Conversation to Review ---", input.parts.join("\n\n"));
  return sections.join("\n");
}

function buildSubprocessReviewPrompt(input) {
  const sections = [
    COMBINED_REVIEW_PROMPT,
    "",
    buildMemoryTargetRoutingGuidance(input.currentProject !== null),
    "",
    "--- Current Memory ---", input.currentMemory || "(empty)",
    "", "--- Current User Profile ---", input.currentUser || "(empty)",
  ];
  if (input.currentProject !== null) sections.push("", "--- Current Project Memory ---", input.currentProject || "(empty)");
  if (input.currentFailures) sections.push("", "--- Existing Failure Memories ---", input.currentFailures);
  sections.push("", "--- Conversation to Review ---", input.parts.join("\n\n"));
  return sections.join("\n");
}

export function setupBackgroundReview(pi, store, projectStoreRef, config, options = {}) {
  const dbManager = options.dbManager ?? null;
  const projectNameRef = options.projectName ?? null;
  const ensureMemoryReady = options.ensureMemoryReady ?? null;
  let turnsSinceReview = 0;
  let toolCallsSinceReview = 0;
  let userTurnCount = 0;
  let reviewActive = false;
  const sessionAbort = new AbortController();

  async function runReview(ctx) {
    if (sessionAbort.signal.aborted) return;
    const reviewTimeoutMs = resolveReviewCompletionTimeoutMs(config);
    const entries = getBranch(ctx);
    const allParts = formatConversationParts(entries, 0, config.userMessageCustomTypes);
    if (allParts.length < 4) return;
    await ensureMemoryReady?.(ctx);
    if (sessionAbort.signal.aborted) return;
    const parts = Number.isFinite(config.reviewRecentMessages) && config.reviewRecentMessages > 0
      ? allParts.slice(-config.reviewRecentMessages)
      : allParts;
    const activeProjectStore = resolveRef(projectStoreRef);
    const activeProjectName = resolveName(projectNameRef);
    let failureEntries;
    try {
      failureEntries = activeProjectStore
        ? await store.readFailureEntriesForProject(activeProjectName)
        : await store.readFailureEntriesForProject(activeProjectName);
    } catch {
      failureEntries = store.getFailureEntriesForProject(activeProjectName);
    }
    const input = reviewPromptInput(store, activeProjectStore, activeProjectName, parts, failureEntries);
    const subprocessPrompt = buildSubprocessReviewPrompt(input);
    const directPrompt = buildDirectUserPrompt(input);

    let directFailure = null;
    if (usesDirectTransport(config)) {
      const result = await runDirectMemoryCompletion(ctx, store, activeProjectStore, {
        systemPrompt: [DIRECT_REVIEW_SYSTEM_PROMPT, "", buildMemoryTargetRoutingGuidance(activeProjectStore !== null)].join("\n"),
        userPrompt: directPrompt,
        config,
        timeoutMs: reviewTimeoutMs,
        signal: sessionAbort.signal,
      }, activeProjectName);
      if (sessionAbort.signal.aborted) return;
      if (result.ok) {
        if (result.appliedCount > 0) notify(ctx, "💾 Memory auto-reviewed and updated", "info");
        return;
      }
      if (result.fallbackReason === "empty_response" || result.fallbackReason === "aborted" || result.fallbackReason === "empty") return;
      directFailure = result.error || result.fallbackReason;
    }

    const subResult = await runSubprocessPrompt(pi, subprocessPrompt, config, {
      cwd: ctx?.cwd,
      model: resolveChildPiModel(ctx?.model),
      signal: sessionAbort.signal,
      timeoutMs: reviewTimeoutMs,
    });
    if (sessionAbort.signal.aborted) return;
    if (subResult.code === 0) {
      const out = subResult.stdout?.trim() ?? "";
      if (out && !out.toLowerCase().includes("nothing to save")) notify(ctx, "💾 Memory auto-reviewed and updated", "info");
    } else if (directFailure) {
      notify(ctx, `Memory auto-review failed in both transports. Direct: ${String(directFailure).slice(0, 300)}. Subprocess: ${cleanChildStderr(subResult.stderr).slice(0, 300) || `exit code ${subResult.code}`}. Check the active model/provider or set llmModelOverride.`, "warning");
    }
  }

  pi.on("session_shutdown", async () => {
    sessionAbort.abort();
  });

  pi.on("message_end", async (event, _ctx) => {
    const message = projectUserMessage(event.message, config.userMessageCustomTypes);
    if (message) userTurnCount++;
  });

  pi.on("turn_end", async (event, ctx) => {
    turnsSinceReview++;
    if (!config.reviewEnabled || sessionAbort.signal.aborted || reviewActive) return;
    try {
      const msg = event?.message;
      if (msg?.role === "assistant" && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block && typeof block === "object" && (block.type === "toolCall" || block.type === "tool_use")) toolCallsSinceReview++;
        }
      }
    } catch { /* turn-based fallback only */ }
    const turnThresholdMet = turnsSinceReview >= config.nudgeInterval;
    const toolCallThresholdMet = toolCallsSinceReview >= config.nudgeToolCalls;
    if (!turnThresholdMet && !toolCallThresholdMet) return;
    if (userTurnCount < 3) return;
    turnsSinceReview = 0;
    toolCallsSinceReview = 0;
    reviewActive = true;
    runReview(ctx).catch(() => {}).finally(() => { reviewActive = false; });
  });
}

export function setupSessionFlush(pi, store, projectStoreRef, config, dbManager = null, projectNameRef = null, deps = {}) {
  let userTurnCount = 0;

  pi.on("message_end", async (event) => {
    const message = projectUserMessage(event.message, config.userMessageCustomTypes);
    if (message) userTurnCount++;
  });

  async function flush(ctx, signal, timeoutMs, kind) {
    try {
      if (userTurnCount < config.flushMinTurns) return;
      if (timeoutMs <= 0) return;
      const entries = getBranch(ctx);
      const parts = formatConversationParts(entries, config.flushRecentMessages, config.userMessageCustomTypes);
      await deps.ensureMemoryReady?.(ctx);
      const activeProjectStore = resolveRef(projectStoreRef);
      const activeProjectName = resolveName(projectNameRef);
      if (signal?.aborted) return;
      const started = Date.now();
      if (usesDirectTransport(config)) {
        const result = await runDirectMemoryCompletion(ctx, store, activeProjectStore, {
          systemPrompt: [DIRECT_FLUSH_SYSTEM_PROMPT, "", buildMemoryTargetRoutingGuidance(activeProjectStore !== null)].join("\n"),
          userPrompt: buildDirectFlushUserPrompt(store, activeProjectStore, parts),
          config,
          timeoutMs,
          signal,
        }, activeProjectName);
        if (result.ok) return;
      }
      const elapsed = Date.now() - started;
      const remaining = timeoutMs - elapsed;
      const floor = Math.min(5000, timeoutMs);
      if (signal?.aborted || remaining < floor) {
        if (kind === "compact" && !signal?.aborted) {
          notify(ctx, `Memory flush before compact did not save (${elapsed >= timeoutMs ? `timed out after ${timeoutMs}ms` : `only ${Math.max(0, remaining)}ms left of the ${timeoutMs}ms budget`}). Compaction continues. Raise flushCompactTimeoutMs for slow/local models.`, "warning");
        }
        return;
      }
      const flushMessage = [
        FLUSH_PROMPT,
        "",
        buildMemoryTargetRoutingGuidance(activeProjectStore !== null),
        "",
        "--- Conversation ---",
        parts.join("\n\n"),
      ].join("\n");
      const child = await runSubprocessPrompt(pi, flushMessage, config, {
        cwd: ctx?.cwd,
        model: resolveChildPiModel(ctx?.model),
        signal,
        timeoutMs: remaining,
      });
      if (kind === "compact" && !signal?.aborted && child.code !== 0 && !child.killed) {
        notify(ctx, `Memory flush before compact did not save (child exited with code ${child.code}). Compaction continues. Raise flushCompactTimeoutMs for slow/local models.`, "warning");
      }
    } catch {
      // Best-effort flush — never throw into compaction or shutdown.
    }
  }

  pi.on("session_before_compact", async (event, ctx) => {
    if (!config.flushOnCompact) return;
    await flush(ctx, event?.signal, config.flushCompactTimeoutMs ?? DEFAULT_FLUSH_COMPACT_TIMEOUT_MS, "compact");
  });

  pi.on("session_shutdown", async (event, ctx) => {
    if (!config.flushOnShutdown || event?.reason === "reload") return;
    await flush(ctx, undefined, DEFAULT_FLUSH_SHUTDOWN_TIMEOUT_MS, "shutdown");
  });
}

function buildDirectFlushUserPrompt(store, projectStore, parts) {
  const sections = [
    "--- Current Memory ---", store.getMemoryEntries().join(ENTRY_DELIMITER) || "(empty)",
    "", "--- Current User Profile ---", store.getUserEntries().join(ENTRY_DELIMITER) || "(empty)",
  ];
  if (projectStore) {
    sections.push("", "--- Current Project Memory ---", projectStore.getMemoryEntries().join(ENTRY_DELIMITER) || "(empty)");
  }
  sections.push("", "--- Conversation ---", parts.join("\n\n"));
  return sections.join("\n");
}

function compileCorrectionPatterns(configured, defaults) {
  if (configured === undefined) return defaults;
  const patterns = [];
  for (const source of configured) {
    try { patterns.push(new RegExp(source, "i")); } catch { /* ignore invalid */ }
  }
  return patterns;
}

function escapeRegexLiteral(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasDirectiveWord(remainder, words) {
  if (words.length === 0) return false;
  const source = words.map(escapeRegexLiteral).join("|");
  return new RegExp(`\\b(${source})\\b`, "i").test(remainder);
}

export function isCorrection(text, config = {}) {
  const negativePatterns = compileCorrectionPatterns(config.correctionNegativePatterns, CORRECTION_NEGATIVE_PATTERNS);
  const strongPatterns = compileCorrectionPatterns(config.correctionStrongPatterns, CORRECTION_STRONG_PATTERNS);
  const weakPatterns = compileCorrectionPatterns(config.correctionWeakPatterns, CORRECTION_WEAK_PATTERNS);
  const directiveWords = config.correctionDirectiveWords ?? CORRECTION_DIRECTIVE_WORDS;
  for (const pattern of negativePatterns) if (pattern.test(text)) return false;
  for (const pattern of strongPatterns) if (pattern.test(text)) return true;
  for (const pattern of weakPatterns) {
    if (pattern.test(text)) {
      const match = pattern.exec(text);
      if (match && match.index === 0) {
        const remainder = text.slice(match[0].length).trim();
        if (hasDirectiveWord(remainder, directiveWords)) return true;
      }
    }
  }
  return false;
}

function extractCorrectionDirective(text) {
  const cleaned = text
    .replace(/^(no|wrong|actually|stop|don'?t|that'?s not|I said|I told you)[,\.\s!]+/i, "")
    .replace(/^(please\s+)?/i, "")
    .trim();
  return cleaned || text;
}

export function setupCorrectionDetector(pi, store, projectStoreRef, config, dbManager = null, projectNameRef = null, deps = {}) {
  if (!config.correctionDetection) return;
  let pendingCorrection;
  let turnsSinceLastCorrection = 3;
  let correctionInProgress = false;

  async function saveCorrection(ctx, correctionText) {
    await deps.ensureMemoryReady?.(ctx);
    turnsSinceLastCorrection = 0;
    const entries = getBranch(ctx);
    const parts = formatConversationParts(entries, 6, config.userMessageCustomTypes);
    const activeProjectStore = resolveRef(projectStoreRef);
    const activeProjectName = resolveName(projectNameRef);
    const promptBody = [
      "--- Current Memory ---", store.getMemoryEntries().join(ENTRY_DELIMITER) || "(empty)",
      "", "--- Current User Profile ---", store.getUserEntries().join(ENTRY_DELIMITER) || "(empty)",
    ];
    if (activeProjectStore) {
      promptBody.push("", "--- Current Project Memory ---", activeProjectStore.getMemoryEntries().join(ENTRY_DELIMITER) || "(empty)");
    }
    promptBody.push("", "--- User Correction to Save ---", correctionText, "", "--- Recent Conversation ---", parts.join("\n\n"));

    let savedViaLlm = false;
    let handledDirect = false;
    if (usesDirectTransport(config)) {
      const result = await runDirectMemoryCompletion(ctx, store, activeProjectStore, {
        systemPrompt: [DIRECT_CORRECTION_SYSTEM_PROMPT, "", buildMemoryTargetRoutingGuidance(activeProjectStore !== null)].join("\n"),
        userPrompt: promptBody.join("\n"),
        config,
        timeoutMs: 30000,
        signal: ctx?.signal,
      }, activeProjectName);
      if (result.ok) {
        savedViaLlm = result.appliedCount > 0;
        handledDirect = true;
      }
    }
    if (!handledDirect) {
      const subprocessPrompt = [CORRECTION_SAVE_PROMPT, "", buildMemoryTargetRoutingGuidance(activeProjectStore !== null), "", ...promptBody].join("\n");
      const result = await runSubprocessPrompt(pi, subprocessPrompt, config, {
        cwd: ctx?.cwd,
        model: resolveChildPiModel(ctx?.model),
        signal: ctx?.signal,
        timeoutMs: 30000,
      });
      if (result.code === 0 && result.stdout) {
        const output = result.stdout.trim();
        savedViaLlm = Boolean(output) && !output.toLowerCase().includes("nothing to save");
      }
    }
    if (savedViaLlm) notify(ctx, "🔧 Correction detected — memory updated", "info");
    try {
      const directive = extractCorrectionDirective(correctionText);
      await store.addFailure(directive, {
        category: "correction",
        failureReason: "User corrected the agent",
        project: activeProjectStore ? activeProjectName ?? undefined : undefined,
      });
    } catch { /* best effort */ }
  }

  pi.on("message_end", async (event, _ctx) => {
    const message = projectUserMessage(event?.message, config.userMessageCustomTypes);
    if (!message) return;
    const text = getMessageText(message, 1000);
    if (!text) return;
    if (isCorrection(text, config)) pendingCorrection = text;
  });

  pi.on("turn_end", async (_event, ctx) => {
    if (!pendingCorrection) {
      turnsSinceLastCorrection++;
      return;
    }
    if (correctionInProgress) return;
    const correctionText = pendingCorrection;
    pendingCorrection = undefined;
    if (turnsSinceLastCorrection < 3) return;
    correctionInProgress = true;
    try {
      await saveCorrection(ctx, correctionText);
    } catch {
      // Best effort — don't block the session.
    } finally {
      correctionInProgress = false;
    }
  });
}

function entriesForTarget(store, target) {
  if (target === "user") return store.getUserEntries();
  if (target === "failure") return store.getAllFailureEntries();
  return store.getMemoryEntries();
}

function labelForTarget(target, toolTarget) {
  if (toolTarget === "project") return "Project Memory";
  if (target === "user") return "User Profile";
  if (target === "failure") return "Failure Memory";
  return "Memory";
}

function usageSignalsSectionText(usageSignals, entries) {
  if (!usageSignals || usageSignals.size === 0 || entries.length === 0) return null;
  const tracked = [];
  const never = [];
  for (const entry of entries) {
    const signal = usageSignals.get(entry.trim());
    const excerpt = entry.replace(/\s+/g, " ").trim().slice(0, 80);
    if (signal) tracked.push({ entry, signal });
    else never.push(`- never recalled: "${excerpt}"`);
  }
  if (tracked.length === 0) return null;
  tracked.sort((a, b) => b.signal.hits - a.signal.hits);
  const lines = [
    "--- Usage Signals (memory_search recall tracking) ---",
    ...tracked.slice(0, 20).map(({ signal, entry }) => `- recalled ${signal.hits}x, last ${signal.lastHit}: "${entry.replace(/\s+/g, " ").trim().slice(0, 80)}"`),
    ...never.slice(0, 20),
    "Treat these as tie-breakers, not removal orders: well-recalled entries are load-bearing; never-recalled entries are weaker keep candidates.",
  ];
  return lines.join("\n");
}

function buildConsolidationPrompt(target, toolTarget, entries, usageSignals, scoped = false) {
  const lines = [
    CONSOLIDATION_PROMPT,
    "",
    `--- Current ${labelForTarget(target, toolTarget)} Entries ---`,
    entries.join(ENTRY_DELIMITER) || "(empty)",
  ];
  const signals = usageSignalsSectionText(usageSignals, entries);
  if (signals) lines.push("", signals);
  lines.push("", `Use memory_add, memory_replace, or memory_remove to consolidate. Target: '${toolTarget}'`);
  if (scoped) lines.push("This pass covers ONLY the entries listed above. Do NOT modify entries not listed above.");
  return lines.join("\n");
}

function takeChunk(entries, chunkChars) {
  const batch = [];
  let length = 0;
  for (const entry of entries) {
    const entryLength = entry.length + ENTRY_DELIMITER.length;
    if (batch.length > 0 && length + entryLength > chunkChars) break;
    batch.push(entry);
    length += entryLength;
  }
  return batch;
}

export async function triggerConsolidation(pi, store, target, signal, timeoutMs = DEFAULT_CONSOLIDATION_TIMEOUT_MS, toolTarget = target, config = {}, directCtx = null, dbManager = null, projectName = null, deps = {}) {
  const entries = entriesForTarget(store, target);
  if (entries.length === 0) return { consolidated: true, rounds: 0 };
  let usageSignals = null;
  if (dbManager && config.consolidationUsageSignals !== false) {
    try {
      usageSignals = getMemoryUsageSignals(dbManager, {
        target,
        project: toolTarget === "project" ? projectName ?? null : null,
      });
    } catch { usageSignals = null; }
  }

  if (directCtx && usesDirectTransport(config)) {
    const signals = usageSignalsSectionText(usageSignals, entries);
    const result = await runDirectMemoryCompletion(directCtx, store, toolTarget === "project" ? store : null, {
      systemPrompt: DIRECT_CONSOLIDATION_SYSTEM_PROMPT,
      userPrompt: [
        `--- Current ${labelForTarget(target, toolTarget)} Entries (target: '${toolTarget}') ---`,
        entries.join(ENTRY_DELIMITER) || "(empty)",
        ...(signals ? ["", signals] : []),
        "",
        `Only emit operations with "target": "${toolTarget}".`,
      ].join("\n"),
      config,
      timeoutMs,
      signal,
      requireAtomicShrink: true,
      expectedTarget: toolTarget,
    }, projectName);
    if (result.ok && result.appliedCount > 0) return { consolidated: true };
    if (result.ok && result.fallbackReason === "empty_response") {
      return { consolidated: false, error: "Model returned an empty completion; no consolidation attempted" };
    }
  }

  const chunkChars = typeof config.consolidationChunkChars === "number" && config.consolidationChunkChars >= 500
    ? config.consolidationChunkChars
    : DEFAULT_CONSOLIDATION_CHUNK_CHARS;
  const chunking = config.consolidationChunking === true;
  const goal = store.capacityGoal?.(target) ?? chunkChars;

  if (!chunking) {
    const prompt = buildConsolidationPrompt(target, toolTarget, entries, usageSignals);
    const result = await runSubprocessPrompt(pi, prompt, config, { signal, timeoutMs });
    if (result.code === 0) return { consolidated: true };
    const stderr = cleanChildStderr(result.stderr);
    const terminated = result.killed || result.code === 124 || result.code === 143;
    return {
      consolidated: false,
      error: terminated
        ? `Consolidation subprocess was terminated (likely timeout or cancellation). Timeout: ${timeoutMs}ms.`
        : `Consolidation process exited with code ${result.code}: ${stderr.slice(0, 200) || "unknown error"}`,
    };
  }

  let promptEntries = entries;
  if (store.capacityUsage?.(target) <= goal) return { consolidated: true, rounds: 0 };
  const deadline = Date.now() + timeoutMs;
  let completedRounds = 0;
  let progressRounds = 0;
  const notes = [];
  let offset = 0;
  while (completedRounds < 6) {
    promptEntries = entriesForTarget(store, target);
    if (promptEntries.length === 0) break;
    const promptTotal = promptEntries.join(ENTRY_DELIMITER).length;
    if (promptTotal <= chunkChars && (store.capacityUsage?.(target) ?? promptTotal) <= goal) break;
    if (signal?.aborted) { notes.push("aborted between consolidation rounds"); break; }
    const remaining = deadline - Date.now();
    if (remaining < 10_000) { notes.push(`consolidation time budget (${timeoutMs}ms) exhausted; retrigger consolidation to continue from current state`); break; }
    if (offset >= promptEntries.length) offset = 0;
    const fitsOneChunk = promptTotal <= chunkChars;
    const usageBefore = store.capacityUsage?.(target) ?? promptTotal;
    const batch = fitsOneChunk ? promptEntries : takeChunk(promptEntries.slice(offset), chunkChars);
    const result = await runSubprocessPrompt(pi, buildConsolidationPrompt(target, toolTarget, batch, usageSignals, !fitsOneChunk), config, {
      signal,
      timeoutMs: Math.min(timeoutMs, remaining),
    });
    await store.loadFromDisk();
    const usageAfter = store.capacityUsage?.(target) ?? entriesForTarget(store, target).join(ENTRY_DELIMITER).length;
    const shrank = usageAfter < usageBefore;
    if (result.code !== 0) {
      if (shrank) {
        progressRounds++;
        notes.push(`round ${completedRounds + 1} shrank the store and then failed: ${cleanChildStderr(result.stderr).slice(0, 200) || `exit code ${result.code}`}`);
      } else {
        notes.push(cleanChildStderr(result.stderr).slice(0, 200) || `consolidation process exited with code ${result.code}`);
      }
      break;
    }
    completedRounds++;
    if (!shrank) {
      if (fitsOneChunk) {
        notes.push(`consolidation could not shrink the remaining ${promptTotal} chars (capacity goal ${goal})`);
        break;
      }
      offset = (offset + batch.length) % Math.max(entriesForTarget(store, target).length, 1);
      continue;
    }
    progressRounds++;
    offset = (offset + batch.length) % Math.max(entriesForTarget(store, target).length, 1);
    if (usageAfter <= goal) break;
    if (fitsOneChunk) break;
  }
  if (progressRounds > 0) {
    const usageEnd = store.capacityUsage?.(target) ?? 0;
    if (usageEnd > goal) notes.push(`store still ${usageEnd - goal} chars over its ${goal}-char capacity goal`);
    return { consolidated: true, partial: notes.length > 0, rounds: completedRounds, ...(notes.length ? { error: notes.join("; ") } : {}) };
  }
  notes.push(`consolidation could not shrink the store toward its ${goal}-char capacity goal`);
  return { consolidated: false, error: notes.join("; ") };
}

export function registerConsolidateCommand(pi, store, config, projectStoreRef, projectNameRef, dbManager) {
  pi.registerCommand("memory-consolidate", {
    description: "Manually trigger memory consolidation to free up space",
    handler: async (_args, ctx) => {
      const results = [];
      const activeProjectStore = resolveRef(projectStoreRef);
      const activeProjectName = resolveName(projectNameRef);
      const targets = [
        { label: "memory", store, target: "memory", toolTarget: "memory" },
        { label: "user", store, target: "user", toolTarget: "user" },
        { label: "failure", store, target: "failure", toolTarget: "failure" },
      ];
      if (activeProjectStore) {
        targets.push({ label: activeProjectName ? `project:${activeProjectName}` : "project", store: activeProjectStore, target: "memory", toolTarget: "project" });
      }
      notify(ctx, `🔄 Starting memory consolidation for ${targets.length} target${targets.length === 1 ? "" : "s"}...`, "info");
      for (const item of targets) {
        const entries = entriesForTarget(item.store, item.target);
        if (entries.length === 0) {
          results.push(`${item.label}: (empty, nothing to consolidate)`);
          continue;
        }
        notify(ctx, `⏳ Consolidating ${item.label}...`, "info");
        const result = await triggerConsolidation(
          pi, item.store, item.target, ctx?.signal, config.consolidationTimeoutMs,
          item.toolTarget, config, ctx, dbManager, activeProjectName,
        );
        if (result.consolidated) {
          await item.store.loadFromDisk();
          const roundsNote = result.rounds ? ` (${result.rounds} round${result.rounds === 1 ? "" : "s"})` : "";
          const partialNote = result.partial ? ` ⚠️ partial: ${result.error ?? "incomplete"}` : "";
          results.push(`${item.label}: ✅ consolidated${roundsNote}${partialNote}`);
        } else {
          results.push(`${item.label}: ❌ ${result.error}`);
        }
      }
      const summary = `\n  🔄 Memory Consolidation\n  ${"─".repeat(30)}\n${results.map((r) => `  ${r}`).join("\n")}`;
      notify(ctx, summary, "info");
    },
  });
}

export function registerInsightsCommand(pi, store, projectStoreRef, projectNameRef, dbManager = null) {
  pi.registerCommand("memory-insights", {
    description: "Show what's stored in persistent memory",
    handler: async (_args, ctx) => {
      const memoryEntries = store.getMemoryEntries();
      const userEntries = store.getUserEntries();
      const activeProjectStore = resolveRef(projectStoreRef);
      const activeProjectName = resolveName(projectNameRef);
      const projectEntries = activeProjectStore ? activeProjectStore.getMemoryEntries() : null;
      const lines = ["", "  ╔══════════════════════════════════════════════╗", "  ║            🧠 Memory Insights                ║", "  ╚══════════════════════════════════════════════╝", ""];
      lines.push("  📋 MEMORY (your personal notes)", `  ${"─".repeat(44)}`);
      if (!memoryEntries.length) lines.push("  (empty)");
      else memoryEntries.forEach((e, i) => lines.push(`  ${i + 1}. ${e.length > 100 ? e.slice(0, 100) + "..." : e}`));
      lines.push("", "  👤 USER PROFILE", `  ${"─".repeat(44)}`);
      if (!userEntries.length) lines.push("  (empty)");
      else userEntries.forEach((e, i) => lines.push(`  ${i + 1}. ${e.length > 100 ? e.slice(0, 100) + "..." : e}`));
      lines.push("");
      if (projectEntries !== null) {
        lines.push(`  📁 PROJECT MEMORY: ${activeProjectName ?? ""}`, `  ${"─".repeat(44)}`);
        if (!projectEntries.length) lines.push("  (empty)");
        else projectEntries.forEach((e, i) => lines.push(`  ${i + 1}. ${e.length > 100 ? e.slice(0, 100) + "..." : e}`));
        lines.push("");
      }
      if (dbManager) {
        try {
          const addUsage = (label, target, project) => {
            const signals = getMemoryUsageSignals(dbManager, { target, project });
            const total = Number(dbManager.getDb().prepare("SELECT COUNT(*) as count FROM memories WHERE target = ? AND project IS ?").get(target, project)?.count ?? 0);
            if (total === 0) return;
            lines.push(`  🔍 USAGE — ${label}: ${signals.size} of ${total} entries recalled via memory_search`);
            if (signals.size === 0) lines.push("  (no recorded recalls yet — usage accrues as memory_search runs)");
            else {
              const top = [...signals.entries()].sort((a, b) => b[1].hits - a[1].hits).slice(0, 5);
              top.forEach(([content, signal], i) => {
                const excerpt = content.replace(/\s+/g, " ").trim().slice(0, 67);
                lines.push(`  ${i + 1}. ${signal.hits}x (last ${signal.lastHit}) — ${excerpt}${content.length > 67 ? "..." : ""}`);
              });
            }
            lines.push("");
          };
          addUsage("global memory", "memory", null);
          if (activeProjectStore && activeProjectName) addUsage(`project:${activeProjectName}`, "memory", activeProjectName);
        } catch { /* fail open */ }
      }
      notify(ctx, lines.join("\n"), "info");
    },
  });
}

export function registerSkillsCommand(pi, skillStore, config = {}) {
  pi.registerCommand("memory-skills", {
    description: "List and manage saved procedural skills",
    handler: async (_args, ctx) => {
      const skills = await skillStore.loadIndex();
      const lines = ["", "  🧠 Procedural Skills", ""];
      if (skills.length === 0) lines.push("  (no skills saved)");
      for (const skill of skills) {
        const badge = skill.scope === "global" ? "[G]" : "[P]";
        lines.push(`  ${badge} ${skill.skillId} — ${skill.description}`);
        lines.push(`      Path: ${skill.path}`);
      }
      lines.push("");
      notify(ctx, lines.join("\n"), "info");
    },
  });
}

export function registerInterviewCommand(pi, store) {
  pi.registerCommand("memory-interview", {
    description: "Answer a few questions to pre-fill your user profile",
    handler: async (_args, ctx) => {
      const userEntries = store.getUserEntries();
      if (userEntries.length > 0) {
        notify(ctx, `\n  🧠 You already have ${userEntries.length} profile entr${userEntries.length === 1 ? "y" : "ies"}:\n${userEntries.map((e) => `     • ${e.slice(0, 80)}${e.length > 80 ? "..." : ""}`).join("\n")}\n\n  Starting the interview will add to or update these.\n`, "info");
      }
      await ctx?.waitForIdle?.();
      pi.sendUserMessage?.(INTERVIEW_PROMPT);
    },
  });
}

export function registerSwitchProjectCommand(pi, config = {}) {
  pi.registerCommand("memory-switch-project", {
    description: "List available project memories and their entry counts",
    handler: async (_args, ctx) => {
      const projectsDir = resolveProjectsRoot(
        config.projectsMemoryDir ?? "projects-memory",
        resolveWorkspaceMemoryDir(ctx?.cwd ?? process.cwd()),
      );
      let projects = [];
      try {
        const entries = await fs.readdir(projectsDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          try { await fs.access(path.join(projectsDir, entry.name, MEMORY_FILE)); projects.push(entry.name); } catch { /* skip */ }
        }
      } catch { /* no dir */ }
      if (projects.length === 0) {
        notify(ctx, "\n  📁 No project memories found.\n\n  Project memory is automatically created when you use memory_add with\n  target 'project' while working in a project directory.\n", "info");
        return;
      }
      const lines = ["", "  ╔══════════════════════════════════════════════╗", "  ║        📁 Project Memory — Switch           ║", "  ╚══════════════════════════════════════════════╝", "", "  Available project memories:", ""];
      for (const proj of projects.sort()) {
        let entryCount = 0;
        try { entryCount = (await fs.readFile(path.join(projectsDir, proj, MEMORY_FILE), "utf-8")).split("\n§\n").filter(Boolean).length; } catch { /* ignore */ }
        lines.push(`  📁 ${proj} (${entryCount} ${entryCount === 1 ? "entry" : "entries"})`);
      }
      lines.push("", "  Use memory_add with target 'project' to manage", "  project-scoped memory. Project is auto-detected from", `  your current directory: ${process.cwd()}`, "");
      notify(ctx, lines.join("\n"), "info");
    },
  });
}

export function registerIndexSessionsCommand(pi, config, dbManager, sessionsDir = resolveSessionsDir()) {
  pi.registerCommand("memory-index-sessions", {
    description: "Import past Pi sessions into the search database",
    handler: async (_args, ctx) => {
      notify(ctx, "🔍 Scanning session directories...", "info");
      try {
        const result = await indexAllSessionsAsync(
          dbManager, sessionsDir, undefined, retentionCutoffMs(config.sessionRetentionDays), config.sessionIndexExclude,
        );
        const stats = getSessionStats(dbManager);
        let output = `\n✅ Session indexing complete!\n\n📊 Results:\n`;
        output += `├─ Sessions processed: ${result.sessionsProcessed}\n`;
        output += `├─ Sessions indexed: ${result.sessionsIndexed}\n`;
        output += `├─ Sessions skipped (already indexed): ${result.sessionsSkipped}\n`;
        if (result.nonSessionSkipped) output += `├─ Non-session files skipped: ${result.nonSessionSkipped}\n`;
        if (result.expiredSkipped) output += `├─ Sessions skipped (outside retention): ${result.expiredSkipped}\n`;
        output += `└─ Messages indexed: ${result.messagesIndexed}\n`;
        if (stats.projects.length > 0) {
          output += `\n📁 Projects indexed:\n`;
          for (const p of stats.projects) output += `├─ ${p.project}: ${p.sessions} sessions, ${p.messages} messages\n`;
        }
        output += `\n📈 Database totals:\n├─ ${stats.totalSessions} sessions\n├─ ${stats.totalMessages} messages\n└─ ${stats.projects.length} projects\n`;
        if (result.errors.length > 0) {
          output += `\n⚠️ Errors (${result.errors.length}):\n`;
          result.errors.slice(0, 3).forEach((err) => { output += `├─ ${err}\n`; });
          if (result.errors.length > 3) output += `└─ ... and ${result.errors.length - 3} more\n`;
        }
        output += `\n💡 Use the session_search tool to search across indexed sessions.`;
        notify(ctx, output, "info");
      } catch (err) {
        notify(ctx, `❌ Session indexing failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    },
  });
}

export function registerSyncMarkdownCommand(pi, dbManager, globalDir, projectsMemoryDir, agentRoot) {
  pi.registerCommand("memory-sync-markdown", {
    description: "Reconcile the SQLite search mirror with Markdown memory files",
    handler: async (_args, ctx) => {
      notify(ctx, "🔄 Reconciling the SQLite search mirror with Markdown memories...", "info");
      try {
        const currentGlobalDir = typeof globalDir === "function"
          ? globalDir(ctx?.cwd ?? process.cwd())
          : (ctx?.cwd ? resolveWorkspaceMemoryDir(ctx.cwd) : globalDir);
        const storageRoot = typeof globalDir === "function" ? currentGlobalDir : (agentRoot ?? currentGlobalDir);
        const counters = await syncMarkdownMemoriesToSqlite(dbManager, currentGlobalDir, projectsMemoryDir, storageRoot, { force: true });
        const lines = [
          "", "✅ Markdown → SQLite sync complete!", "", "📊 Results:",
          `├─ Files scanned: ${counters.filesScanned}`,
          `├─ Entries scanned: ${counters.entriesScanned}`,
          `├─ Imported into SQLite: ${counters.imported}`,
          `├─ Skipped as duplicates: ${counters.skipped}`,
          `└─ Removed orphaned rows: ${counters.removed}`,
        ];
        if (counters.projectCount > 0) lines.push("", `📁 Project memories scanned: ${counters.projectCount}`);
        if (counters.warnings.length > 0) {
          lines.push("", `⚠️ Warnings (${counters.warnings.length}):`);
          counters.warnings.slice(0, 5).forEach((w) => lines.push(`├─ ${w}`));
        }
        lines.push("", "💡 Re-running this command is safe — existing SQLite rows are de-duplicated.");
        notify(ctx, lines.join("\n"), "info");
      } catch (err) {
        notify(ctx, `❌ Markdown sync failed: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    },
  });
}

export function registerPreviewContextCommand(pi, store, projectStoreRef, projectNameRef, config, standing = null) {
  pi.registerCommand("memory-preview-context", {
    description: "Preview the memory policy or legacy memory context blocks",
    handler: async (_args, ctx) => {
      const lines = ["", "  ╔══════════════════════════════════════════════╗", "  ║        Injected Context Preview             ║", "  ╚══════════════════════════════════════════════╝", ""];
      let blockCount = 0;
      if (config.memoryMode === "policy-only") {
        const policyPrompt = resolveMemoryPolicyPrompt(config);
        lines.push("  Mode: policy-only", `  Policy style: ${config.memoryPolicyStyle ?? "full"}`);
        lines.push("  This is the memory policy appended to the system prompt.", "  Full Markdown memories are NOT injected in this mode.", "");
        if (policyPrompt) { blockCount++; lines.push(policyPrompt, ""); }
        else lines.push("  No memory policy context is injected for this policy style.", "");
      } else {
        const activeProjectStore = resolveRef(projectStoreRef);
        const activeProjectName = resolveName(projectNameRef);
        const memoryBlock = store.formatForSystemPrompt();
        const projectBlock = activeProjectStore ? activeProjectStore.formatProjectBlock(activeProjectName ?? "") : "";
        lines.push("  This is the memory context appended to the system prompt.", "");
        if (memoryBlock) { blockCount++; lines.push("  ── MEMORY + USER + RECENT FAILURES ─────────────────────────", memoryBlock, ""); }
        if (projectBlock) { blockCount++; lines.push(`  ── PROJECT MEMORY (${activeProjectName ?? ""}) ─────────────────────────`, projectBlock, ""); }
        if (blockCount === 0) lines.push("  No memory context blocks are currently injected.", "  Add memory entries, then run this command again.", "");
      }
      const rendered = standing?.render?.();
      if (rendered?.block) {
        blockCount++;
        lines.push("  ── STANDING INSTRUCTIONS (always injected) ─────────────────", rendered.block);
        if (rendered.omittedCount > 0) lines.push(`  ⚠️ ${rendered.omittedCount} pinned instruction(s) exceed the budget and are NOT injected.`);
        lines.push("");
      }
      lines.push(`  Blocks shown: ${blockCount}`);
      notify(ctx, lines.join("\n"), "info");
    },
  });
}

function formatPinList(store) {
  const instructions = store.list();
  const lines = ["", "  ╔══════════════════════════════════════════════╗", "  ║          📌 Standing Instructions            ║", "  ╚══════════════════════════════════════════════╝", ""];
  if (instructions.length === 0) {
    lines.push("  (none pinned)", "", "  Pin a rule that must hold in every session:", "    /memory-pin never run find / or other root-wide searches", "");
    return lines;
  }
  const { injectedCount, omittedCount } = store.render();
  const used = instructions.join("\n").length;
  instructions.forEach((instruction, index) => lines.push(`  ${index + 1}. ${instruction}`));
  lines.push("", `  ${instructions.length}/${STANDING_MAX_ENTRIES} entries · ${used}/${STANDING_MAX_CHARS} chars`);
  lines.push(`  Injected into every session: ${injectedCount}`);
  if (omittedCount > 0) lines.push(`  ⚠️ ${omittedCount} over budget and NOT injected — remove or shorten entries.`);
  lines.push(`  File: ${store.getFilePath()}`, "", "  /memory-pin remove <n> · /memory-pin clear", "");
  return lines;
}

export function registerStandingPinCommand(pi, store) {
  pi.registerCommand("memory-pin", {
    description: "Pin a standing instruction that is injected into every session",
    getArgumentCompletions: (prefix) => {
      const trimmed = (prefix ?? "").trimStart();
      if (trimmed.includes(" ")) return null;
      return ["list", "remove", "clear"].filter((name) => name.startsWith(trimmed)).map((name) => ({ value: name, label: name }));
    },
    handler: async (args, ctx) => {
      if (!store.isLoaded()) await store.load();
      const input = (args ?? "").trim();
      const [head, ...rest] = input.split(/\s+/);
      const subcommand = head?.toLowerCase();
      if (input === "" || (subcommand === "list" && rest.length === 0)) {
        notify(ctx, formatPinList(store).join("\n"), "info");
        return;
      }
      if (subcommand === "clear" && rest.length === 0) {
        const result = await store.clear();
        notify(ctx, result.success ? `📌 ${result.message}` : `❌ ${result.error}`, result.success ? "info" : "warning");
        return;
      }
      if (subcommand === "remove" && (rest.length === 0 || (rest.length === 1 && /^[+-]?\d+$/.test(rest[0])))) {
        const result = await store.remove(Number(rest[0]));
        if (!result.success) { notify(ctx, `❌ ${result.error}`, "warning"); return; }
        notify(ctx, [`📌 ${result.message}`, "", ...formatPinList(store)].join("\n"), "info");
        return;
      }
      const result = await store.add(input);
      if (!result.success) { notify(ctx, `❌ ${result.error}`, "warning"); return; }
      notify(ctx, [`📌 ${result.message}`, "", "  This is now injected into every session, in all memory modes.", "  It takes effect from your next message.", ""].join("\n"), "info");
    },
  });
}

export function registerLearnMemoryCommand(pi) {
  pi.registerCommand("learn-memory-tool", {
    description: "Learn how to use the workspace memory extension effectively",
    handler: async (_args, ctx) => {
      notify(ctx, [
        "",
        "  ╔══════════════════════════════════════════════╗",
        "  ║           📦 Hermes Memory Guide             ║",
        "  ╚══════════════════════════════════════════════╝",
        "",
        "  Stores: MEMORY.md (agent notes), USER.md (profile), failures.md (lessons),",
        "  project MEMORY.md, standing instructions, procedural skills.",
        "  The SQLite database (memory/memory.sqlite) always lives in the workspace root.",
        "",
        "  Tools: memory_add, memory_replace, memory_remove, memory_search,",
        "  session_search, skill_manage.",
        "",
        "  Commands: /memory-insights, /memory-skills, /memory-consolidate,",
        "  /memory-interview, /memory-switch-project, /memory-index-sessions,",
        "  /memory-sync-markdown, /memory-preview-context, /memory-pin.",
        "",
        "  Save durable preferences, corrections, environment facts and conventions.",
        "  Do not save temporary task state or session progress.",
        "",
      ].join("\n"), "info");
    },
  });
}

export { applyReviewOperations };
