/**
 * MemoryStore — Markdown-backed persistent memory with §-delimited entries,
 * metadata comments, atomic writes, content scanning, and optional overflow
 * consolidation / FIFO eviction.
 *
 * Storage files live in the configured memory directory (the workspace
 * `memory/` subdirectory by default). The SQLite search mirror lives in the
 * same workspace memory directory; synchronization is handled by the mutation
 * observer and tool layer.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { scanContent } from "./content-scanner.js";
import { normalizeMemoryLookupText } from "./memory-lookup.js";
import { withFileLock, atomicWriteFile } from "./lock.js";
import {
  ENTRY_DELIMITER,
  DEFAULT_MEMORY_CHAR_LIMIT,
  DEFAULT_USER_CHAR_LIMIT,
  DEFAULT_OVERFLOW_GRACE_MS,
  DEFAULT_FAILURE_INJECTION_MAX_AGE_DAYS,
  DEFAULT_FAILURE_INJECTION_MAX_ENTRIES,
  MEMORY_FILE,
  USER_FILE,
  FAILURE_FILE,
} from "../constants.js";
import { resolveWorkspaceMemoryDir } from "../paths.js";
import { fenceMemoryContext } from "../prompt-context.js";

function today() {
  return new Date().toISOString().split("T")[0];
}

function splitSentences(line) {
  return line.split(/(?<=[.!?;])\s+|(?<=[。！？；])/u).map((s) => s.trim()).filter(Boolean);
}

export class MemoryStore {
  constructor(config) {
    this.config = config;
    this.memoryEntries = [];
    this.userEntries = [];
    this.failureEntries = [];
    this.snapshot = { memory: "", user: "" };
    this.consolidator = null;
    this.mutationObserver = null;
    this.overflowSince = {};
    this.fileFingerprints = {};
  }

  setConsolidator(fn) {
    this.consolidator = fn;
  }

  setMutationObserver(fn) {
    this.mutationObserver = fn;
  }

  get memoryDir() {
    return this.config.memoryDir ?? resolveWorkspaceMemoryDir();
  }

  pathFor(target) {
    if (target === "user") return path.join(this.memoryDir, USER_FILE);
    if (target === "failure") return path.join(this.memoryDir, FAILURE_FILE);
    return path.join(this.memoryDir, MEMORY_FILE);
  }

  getStorageIdentity(target) {
    return path.resolve(this.pathFor(target));
  }

  entriesFor(target) {
    if (target === "user") return this.userEntries;
    if (target === "failure") return this.failureEntries;
    return this.memoryEntries;
  }

  setEntries(target, entries) {
    if (target === "user") this.userEntries = entries;
    else if (target === "failure") this.failureEntries = entries;
    else this.memoryEntries = entries;
  }

  charLimit(target) {
    if (target === "failure") return (this.config.memoryCharLimit ?? DEFAULT_MEMORY_CHAR_LIMIT) * 2;
    if (target === "user") return this.config.userCharLimit ?? DEFAULT_USER_CHAR_LIMIT;
    return this.config.memoryCharLimit ?? DEFAULT_MEMORY_CHAR_LIMIT;
  }

  capacityGoal(target) {
    return this.charLimit(target);
  }

  capacityUsage(target) {
    return this.charCount(target);
  }

  get capEnforced() {
    return this.config.memoryMode !== "policy-only";
  }

  charCount(target) {
    const entries = this.entriesFor(target);
    return entries.length ? entries.join(ENTRY_DELIMITER).length : 0;
  }

  memoryOverflowStrategy() {
    return this.config.memoryOverflowStrategy ?? (this.config.autoConsolidate ? "auto-consolidate" : "reject");
  }

  overflowGraceMs() {
    const configured = this.config.overflowGraceMs;
    return Number.isFinite(configured) && configured !== undefined && configured >= 0
      ? configured
      : DEFAULT_OVERFLOW_GRACE_MS;
  }

  async readFileState(filePath) {
    try {
      const raw = await fs.readFile(filePath, "utf-8");
      const entries = raw.trim()
        ? raw.split(ENTRY_DELIMITER).map((e) => e.trim()).filter(Boolean)
        : [];
      return { entries, raw };
    } catch (error) {
      if (error?.code === "ENOENT") return { entries: [], raw: "" };
      throw error;
    }
  }

  async runOverflowSweep() {
    return { attempted: 0, consolidated: 0, deferred: 0, failed: 0, notes: [] };
  }

  async maintainRecoveryFiles() {
    return { absentEntryArtifactsRetained: 0, absentEntryArtifactsDropped: 0 };
  }

  async loadFromDisk() {
    for (const target of ["memory", "user", "failure"]) {
      const filePath = this.pathFor(target);
      const state = await this.readFileState(filePath);
      this.setEntries(target, [...new Set(state.entries)]);
      this.fileFingerprints[filePath] = state.raw;
    }
    this.snapshot = {
      memory: this.renderEntries("memory", this.memoryEntries),
      user: this.renderEntries("user", this.userEntries),
    };
  }

  renderEntries(target, entries) {
    if (!entries.length) return "";
    const body = entries.map((e) => this.stripMetadata(e)).join(ENTRY_DELIMITER);
    return this.renderBlock(target, body);
  }

  async add(target, content, signal) {
    return this.addWithConsolidation(target, content, signal, 2, "Entry added.");
  }

  async addWithConsolidation(target, content, signal, retriesLeft, addedMessage, project) {
    const result = await this.runTargetMutation(target, (entries) => this.planAdd(target, entries, content, addedMessage, project), signal);
    if (result.success && !this.capEnforced) {
      const advisory = this.overflowAdvisory(target);
      if (advisory) return { ...result, message: `${result.message ?? "Entry added."} ${advisory}` };
      return result;
    }
    if (
      result.success
      || retriesLeft <= 0
      || this.memoryOverflowStrategy() !== "auto-consolidate"
      || !this.consolidator
      || !result.error?.startsWith("Memory at ")
    ) {
      return result;
    }
    const since = this.overflowSince[target];
    if (since !== undefined && Date.now() - since < this.overflowGraceMs()) {
      return {
        ...result,
        error: `${result.error} Automatic consolidation is deferred for ${this.overflowGraceMs()}ms after overflow so you can consolidate '${target}' manually first — retry after the grace window.`,
      };
    }
    let consolidation;
    try {
      consolidation = await this.consolidator(target, signal);
    } catch (error) {
      consolidation = { consolidated: false, error: `consolidator threw ${String(error).slice(0, 200)}` };
    }
    if (consolidation.deferred) {
      return {
        ...result,
        error: `${result.error} Another session is consolidating '${target}' right now, so this entry was not saved — retry in a moment.`,
      };
    }
    if (!consolidation.consolidated) {
      return { ...result, error: `${result.error} Auto-consolidation attempted but failed: ${consolidation.error || "no reason reported"}` };
    }
    await this.loadFromDisk();
    const retried = await this.addWithConsolidation(target, content, signal, retriesLeft - 1, addedMessage, project);
    if (retried.success || !retried.error?.startsWith("Memory at ")) return retried;
    return { ...retried, error: `${retried.error} Auto-consolidation ran but did not free enough space.` };
  }

  overflowAdvisory(target) {
    const usage = this.charCount(target);
    const limit = this.charLimit(target);
    return usage > limit
      ? `Memory is over its ${limit}-char advisory budget (${usage} chars); run /memory-consolidate when convenient.`
      : null;
  }

  async addFailure(content, options = {}) {
    const category = options.category ?? "failure";
    const text = this.buildFailureMemoryText(content, {
      category,
      failureReason: options.failureReason,
      toolState: options.toolState,
      correctedTo: options.correctedTo,
    });
    return this.addWithConsolidation("failure", text, options.signal, 2, "Failure memory added.", options.project);
  }

  planAdd(target, entries, content, addedMessage, project) {
    content = content.trim();
    if (!content) return { success: false, error: "Content cannot be empty." };
    const scanError = scanContent(content);
    if (scanError) return { success: false, error: scanError };
    const delimiterError = this.delimiterError(content);
    if (delimiterError) return { success: false, error: delimiterError };

    const normalizedProject = project?.trim() || null;
    if (entries.some((entry) => {
      const decoded = this.decodeEntry(entry);
      return decoded.text === content && (target !== "failure" || decoded.project === normalizedProject);
    })) {
      return { success: true, message: "Entry already exists (no duplicate added)." };
    }

    const stamp = today();
    const encoded = this.encodeEntry(content, stamp, stamp, project);
    const limit = this.charLimit(target);
    const newTotal = [...entries, encoded].join(ENTRY_DELIMITER).length;
    if (this.capEnforced && newTotal > limit) {
      this.overflowSince[target] ??= Date.now();
      const strategy = this.memoryOverflowStrategy();
      if (strategy === "fifo-evict") return this.planFifoEviction(target, entries, encoded, content.length, limit);
      return this.memoryFullError(target, entries, content.length);
    }
    return { success: true, message: addedMessage, nextEntries: [...entries, encoded] };
  }

  planFifoEviction(target, entries, encoded, contentLength, limit) {
    if (encoded.length > limit) return this.memoryFullError(target, entries, contentLength);
    const remaining = [...entries];
    const evictedEntries = [];
    while ([...remaining, encoded].join(ENTRY_DELIMITER).length > limit && remaining.length > 0) {
      evictedEntries.push(this.stripMetadata(remaining.shift()));
    }
    remaining.push(encoded);
    return {
      success: true,
      message: `Memory updated. Rotated ${evictedEntries.length} older ${evictedEntries.length === 1 ? "entry" : "entries"} to stay within the limit.`,
      nextEntries: remaining,
      evicted_entries: evictedEntries,
      evicted_count: evictedEntries.length,
    };
  }

  memoryFullError(target, rawEntries, contentLength) {
    const current = rawEntries.join(ENTRY_DELIMITER).length;
    const limit = this.charLimit(target);
    return {
      success: false,
      error: `Memory at ${current}/${limit} chars. Adding this entry (${contentLength} chars) would exceed the limit. Replace or remove existing entries first (see the entries list below), then retry this add — all in this turn.`,
      error_code: "cap_exceeded",
      target,
      usage: `${current}/${limit} chars`,
      entry_count: rawEntries.length,
      entries: rawEntries.map((raw) => this.decodeEntry(raw).text),
    };
  }

  async applyMutationPlan(target, operations, options = {}) {
    return this.runTargetMutation(target, (originalEntries) => {
      if (!operations || operations.length === 0) {
        return { success: false, error: "Memory mutation plan requires at least one operation." };
      }
      let plannedEntries = [...originalEntries];
      const stamp = today();
      for (const operation of operations) {
        if (operation.action === "add") {
          const content = operation.content?.trim() ?? "";
          if (!content) return { success: false, error: "Memory mutation add requires content." };
          const normalizedContent = target === "failure" && operation.category
            ? this.buildFailureMemoryText(content, { category: operation.category, failureReason: operation.failureReason })
            : content;
          const scanError = scanContent(normalizedContent);
          if (scanError) return { success: false, error: scanError };
          const delimiterError = this.delimiterError(normalizedContent);
          if (delimiterError) return { success: false, error: delimiterError };
          const normalizedProject = operation.project?.trim() || null;
          if (plannedEntries.some((entry) => {
            const decoded = this.decodeEntry(entry);
            return decoded.text === normalizedContent && (target !== "failure" || decoded.project === normalizedProject);
          })) {
            return { success: false, error: "Memory mutation plan would add a duplicate entry." };
          }
          plannedEntries.push(this.encodeEntry(normalizedContent, stamp, stamp, operation.project));
          continue;
        }
        const oldText = normalizeMemoryLookupText(operation.oldText ?? "");
        if (!oldText) return { success: false, error: `Memory mutation ${operation.action} requires old_text.` };
        const matches = plannedEntries.filter((entry) => this.stripMetadata(entry).includes(oldText));
        if (matches.length === 0) return { success: false, error: `No entry matched '${oldText}'.` };
        if (matches.length > 1 && !this.areDistinctScopedFailureCopies(target, matches)) {
          return { success: false, error: `Multiple entries matched '${oldText}'. Be more specific.` };
        }
        if (operation.action === "remove") {
          const matched = new Set(matches);
          plannedEntries = plannedEntries.filter((entry) => !matched.has(entry));
          continue;
        }
        const content = operation.content?.trim() ?? "";
        if (!content) return { success: false, error: "Memory mutation replace requires content." };
        const scanError = scanContent(content);
        if (scanError) return { success: false, error: scanError };
        const delimiterError = this.delimiterError(content);
        if (delimiterError) return { success: false, error: delimiterError };
        const replacementError = this.validateWholeEntryReplacement(matches, oldText, content);
        if (replacementError) return { success: false, error: replacementError };
        if (this.replacementWouldDuplicate(target, plannedEntries, matches, content)) {
          return { success: false, error: "Replacement would create a duplicate entry." };
        }
        const replacements = new Map(matches.map((entry) => {
          const decoded = this.decodeEntry(entry);
          return [entry, this.encodeEntry(content, decoded.created, stamp, decoded.project ?? undefined)];
        }));
        plannedEntries = plannedEntries.map((entry) => replacements.get(entry) ?? entry);
      }
      const originalTotal = originalEntries.join(ENTRY_DELIMITER).length;
      const plannedTotal = plannedEntries.join(ENTRY_DELIMITER).length;
      if (this.capEnforced && plannedTotal > this.charLimit(target)) {
        return { success: false, error: `Memory mutation plan would put memory at ${plannedTotal}/${this.charLimit(target)} chars.`, error_code: "cap_exceeded" };
      }
      if (options.requireShrink && plannedTotal >= originalTotal) {
        return { success: false, error: `Memory mutation plan did not shrink the target (${originalTotal} -> ${plannedTotal} chars).` };
      }
      return { success: true, message: `Applied ${operations.length} memory operations atomically.`, nextEntries: plannedEntries };
    }, options.signal);
  }

  async replace(target, oldText, newContent, signal) {
    return this.runTargetMutation(target, (entries) => this.planReplace(target, entries, oldText, newContent), signal);
  }

  planReplace(target, entries, oldText, newContent) {
    oldText = normalizeMemoryLookupText(oldText);
    newContent = newContent.trim();
    if (!oldText) return { success: false, error: "old_text cannot be empty." };
    if (!newContent) return { success: false, error: "new_content cannot be empty. Use 'remove' to delete entries." };
    const scanError = scanContent(newContent);
    if (scanError) return { success: false, error: scanError };
    const delimiterError = this.delimiterError(newContent);
    if (delimiterError) return { success: false, error: delimiterError };
    const matches = entries.filter((e) => this.stripMetadata(e).includes(oldText));
    if (matches.length === 0) return { success: false, error: `No entry matched '${oldText}'.` };
    if (matches.length > 1 && !this.areDistinctScopedFailureCopies(target, matches)) {
      return {
        success: false,
        error: `Multiple entries matched '${oldText}'. Be more specific.`,
        matches: matches.map((e) => this.stripMetadata(e).slice(0, 80) + (this.stripMetadata(e).length > 80 ? "..." : "")),
      };
    }
    const replacementError = this.validateWholeEntryReplacement(matches, oldText, newContent);
    if (replacementError) return { success: false, error: replacementError };
    if (this.replacementWouldDuplicate(target, entries, matches, newContent)) {
      return { success: false, error: "Replacement would create a duplicate entry." };
    }
    const stamp = today();
    const replacements = new Map(matches.map((entry) => {
      const decoded = this.decodeEntry(entry);
      return [entry, this.encodeEntry(newContent, decoded.created, stamp, decoded.project ?? undefined)];
    }));
    const testEntries = entries.map((entry) => replacements.get(entry) ?? entry);
    const newTotal = testEntries.join(ENTRY_DELIMITER).length;
    if (this.capEnforced && newTotal > this.charLimit(target)) {
      return { success: false, error: `Replacement would put memory at ${newTotal}/${this.charLimit(target)} chars. Shorten or remove other entries first.`, error_code: "cap_exceeded" };
    }
    return { success: true, message: "Entry replaced.", nextEntries: testEntries };
  }

  async remove(target, oldText, signal) {
    return this.runTargetMutation(target, (entries) => this.planRemove(target, entries, oldText), signal);
  }

  planRemove(target, entries, oldText) {
    oldText = normalizeMemoryLookupText(oldText);
    if (!oldText) return { success: false, error: "old_text cannot be empty." };
    const matches = entries.filter((e) => this.stripMetadata(e).includes(oldText));
    if (matches.length === 0) return { success: false, error: `No entry matched '${oldText}'.` };
    if (matches.length > 1 && !this.areDistinctScopedFailureCopies(target, matches)) {
      return {
        success: false,
        error: `Multiple entries matched '${oldText}'. Be more specific.`,
        matches: matches.map((e) => this.stripMetadata(e).slice(0, 80) + (this.stripMetadata(e).length > 80 ? "..." : "")),
      };
    }
    const matched = new Set(matches);
    return { success: true, message: "Entry removed.", nextEntries: entries.filter((entry) => !matched.has(entry)) };
  }

  formatForSystemPrompt() {
    const parts = [];
    if (this.snapshot.memory) parts.push(fenceMemoryContext(this.snapshot.memory));
    if (this.snapshot.user) parts.push(fenceMemoryContext(this.snapshot.user));
    if (this.config.failureInjectionEnabled !== false) {
      const maxAgeDays = this.config.failureInjectionMaxAgeDays ?? DEFAULT_FAILURE_INJECTION_MAX_AGE_DAYS;
      const maxFailures = this.config.failureInjectionMaxEntries ?? DEFAULT_FAILURE_INJECTION_MAX_ENTRIES;
      const recentFailures = this.getFailureEntries(maxAgeDays);
      if (recentFailures.length > 0) {
        const failures = maxFailures > 0 ? recentFailures.slice(-maxFailures).reverse() : [];
        if (failures.length > 0) {
          const failureBlock = `RECENT FAILURES & LESSONS (learn from these):\n${failures.map((e) => "• " + e).join("\n")}`;
          parts.push(fenceMemoryContext(failureBlock));
        }
      }
    }
    return parts.join("\n\n");
  }

  formatProjectBlock(projectName) {
    if (!this.memoryEntries.length) return "";
    const content = this.memoryEntries.map((e) => this.stripMetadata(e)).join(ENTRY_DELIMITER);
    const block = this.renderBlock("memory", content, `PROJECT MEMORY: ${projectName}`);
    return block ? fenceMemoryContext(block) : "";
  }

  getAllFailureEntries() {
    return this.failureEntries.map((e) => this.stripMetadata(e));
  }

  getFailureEntries(maxAgeDays = 7) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - maxAgeDays);
    const cutoffDate = cutoff.toISOString().split("T")[0];
    return this.failureEntries
      .map((raw) => this.decodeEntry(raw))
      .filter((entry) => entry.lastReferenced >= cutoffDate || entry.created >= cutoffDate)
      .map((entry) => entry.text)
      .filter((text) => scanContent(text) === null);
  }

  getFailureEntriesForProject(project) {
    return this.decodeReviewFailureEntries(this.failureEntries, project);
  }

  async readFailureEntriesForProject(project) {
    const state = await this.readFileState(this.pathFor("failure"));
    return this.decodeReviewFailureEntries(state.entries, project);
  }

  decodeReviewFailureEntries(rawEntries, project) {
    return rawEntries
      .map((entry) => this.decodeEntry(entry))
      .filter((entry) => entry.project === null || (project !== null && entry.project === project))
      .map((entry) => entry.text)
      .filter((text) => scanContent(text) === null);
  }

  getMemoryEntries() {
    return this.memoryEntries.map((e) => this.stripMetadata(e));
  }

  getUserEntries() {
    return this.userEntries.map((e) => this.stripMetadata(e));
  }

  getRawEntriesForSync(target) {
    return [...this.entriesFor(target)];
  }

  encodeEntry(text, created, lastReferenced, project) {
    const projectMetadata = project?.trim()
      ? `, project64=${Buffer.from(project.trim(), "utf-8").toString("base64url")}`
      : "";
    return `${text} <!-- created=${created}, last=${lastReferenced}${projectMetadata} -->`;
  }

  decodeEntry(raw) {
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

  stripMetadata(text) {
    return this.decodeEntry(text).text;
  }

  validateWholeEntryReplacement(entries, oldText, newContent) {
    for (const entry of entries) {
      const entryLines = this.stripMetadata(entry).split("\n").map((line) => line.trim()).filter(Boolean);
      const units = entryLines.length === 1 ? splitSentences(entryLines[0]) : entryLines;
      if (units.length <= 1) continue;
      const unitName = entryLines.length === 1 ? "sentences" : "lines";
      const missingUnits = units.filter((unit) => !unit.includes(oldText) && !newContent.includes(unit));
      if (missingUnits.length > 0) {
        return (
          `Refusing replace: the matched entry has ${units.length} ${unitName}, but 'content' `
          + `does not include ${missingUnits.length} of them: ${JSON.stringify(missingUnits)}. `
          + `replace() swaps the WHOLE entry, so 'content' must contain everything you want to `
          + `keep from it (not just the changed part), or split the entry into separate `
          + `single-fact entries first.`
        );
      }
    }
    return undefined;
  }

  replacementWouldDuplicate(target, entries, matches, content) {
    const replacedEntries = new Set(matches);
    const replacedProjects = new Set(matches.map((entry) => this.decodeEntry(entry).project));
    return entries.some((entry) => {
      if (replacedEntries.has(entry)) return false;
      const decoded = this.decodeEntry(entry);
      return decoded.text === content && (target !== "failure" || replacedProjects.has(decoded.project));
    });
  }

  areDistinctScopedFailureCopies(target, entries) {
    if (target !== "failure") return false;
    const visibleTexts = new Set(entries.map((entry) => this.stripMetadata(entry)));
    const scopes = new Set(entries.map((entry) => this.decodeEntry(entry).project));
    return visibleTexts.size === 1 && scopes.size === entries.length;
  }

  delimiterError(content) {
    return content.includes(ENTRY_DELIMITER)
      ? "Content cannot contain the entry delimiter (\\n§\\n)."
      : undefined;
  }

  buildFailureMemoryText(content, options) {
    const parts = [`[${options.category}] ${content.trim()}`];
    if (options.failureReason) parts.push(`Failed: ${options.failureReason}`);
    if (options.toolState) parts.push(`Tool state: ${options.toolState}`);
    if (options.correctedTo) parts.push(`Corrected to: ${options.correctedTo}`);
    return parts.join(" — ");
  }

  usageLabel(current, limit) {
    if (!this.capEnforced) return `${current} chars`;
    const pct = limit > 0 ? Math.min(100, Math.floor((current / limit) * 100)) : 0;
    return `${pct}% — ${current}/${limit} chars`;
  }

  renderBlock(target, content, headerOverride) {
    if (!content) return "";
    const limit = this.charLimit(target);
    const usage = this.usageLabel(content.length, limit);
    const header = headerOverride
      ? `${headerOverride} [${usage}]`
      : target === "user"
        ? `USER PROFILE (who the user is) [${usage}]`
        : `MEMORY (your personal notes) [${usage}]`;
    const separator = "═".repeat(46);
    return `${separator}\n${header}\n${separator}\n${content}`;
  }

  successResponse(target, message) {
    const entries = this.entriesFor(target);
    const resp = {
      success: true,
      target,
      usage: this.usageLabel(this.charCount(target), this.charLimit(target)),
      entry_count: entries.length,
    };
    if (message) resp.message = message;
    return resp;
  }

  async runTargetMutation(target, plan, signal) {
    const filePath = this.pathFor(target);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    return withFileLock(filePath, async () => {
      if (signal?.aborted) return { success: false, error: "Memory mutation cancelled.", error_code: "cancelled" };
      const state = await this.readFileState(filePath);
      this.setEntries(target, [...new Set(state.entries)]);
      const before = [...this.entriesFor(target)];
      const { nextEntries, ...result } = plan(before);
      if (!nextEntries) {
        const finalized = { ...result, ...(result.success ? this.successResponse(target, result.message) : {}) };
        if (this.mutationObserver && result.success) {
          const warning = await this.mutationObserver(target, [...state.entries]);
          if (warning) finalized.message = finalized.message ? `${finalized.message} Warning: ${warning}` : warning;
        }
        return finalized;
      }
      const content = nextEntries.length ? nextEntries.join(ENTRY_DELIMITER) : "";
      await atomicWriteFile(filePath, content);
      const written = await this.readFileState(filePath);
      this.setEntries(target, [...new Set(written.entries)]);
      this.fileFingerprints[filePath] = written.raw;
      const finalized = { ...result, ...this.successResponse(target, result.message) };
      if (this.mutationObserver) {
        const warning = await this.mutationObserver(target, [...written.entries]);
        if (warning && finalized.success) {
          finalized.message = finalized.message ? `${finalized.message} Warning: ${warning}` : warning;
        }
      }
      if (this.capEnforced) delete this.overflowSince[target];
      return finalized;
    });
  }
}
