import * as fs from "node:fs";
import * as path from "node:path";
import {
  DEFAULT_MEMORY_CHAR_LIMIT,
  DEFAULT_USER_CHAR_LIMIT,
  DEFAULT_PROJECT_CHAR_LIMIT,
  DEFAULT_PROJECTS_MEMORY_DIR,
  DEFAULT_NUDGE_INTERVAL,
  DEFAULT_FLUSH_MIN_TURNS,
  DEFAULT_NUDGE_TOOL_CALLS,
  DEFAULT_REVIEW_RECENT_MESSAGES,
  DEFAULT_FLUSH_RECENT_MESSAGES,
  DEFAULT_CONSOLIDATION_CHUNKING,
  DEFAULT_CONSOLIDATION_CHUNK_CHARS,
  DEFAULT_CONSOLIDATION_TIMEOUT_MS,
  DEFAULT_FLUSH_COMPACT_TIMEOUT_MS,
  DEFAULT_REVIEW_COMPLETION_TIMEOUT_MS,
  REVIEW_COMPLETION_TIMEOUT_MIN_MS,
  REVIEW_COMPLETION_TIMEOUT_MAX_MS,
  CONSOLIDATION_CHUNK_CHARS_MIN,
  DEFAULT_OVERFLOW_GRACE_MS,
  DEFAULT_FAILURE_INJECTION_MAX_AGE_DAYS,
  DEFAULT_FAILURE_INJECTION_MAX_ENTRIES,
  DEFAULT_SESSION_RETENTION_DAYS,
} from "./constants.js";
import { AGENT_ROOT, normalizeConfiguredMemoryDir, normalizeProjectsMemoryDir, resolveWorkspaceMemoryDir } from "./paths.js";

const MEMORY_OVERFLOW_STRATEGIES = ["auto-consolidate", "reject", "fifo-evict"];
const SESSION_SEARCH_VARIANTS = ["legacy", "anchors"];
const REVIEW_TRANSPORTS = ["direct", "subprocess"];
const PROJECT_SKILLS_LOCATIONS = ["home", "repo"];
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const PATH_SEPARATOR_RE = /[\\/]/;

function sanitizeSessionIndexExclude(value) {
  const accepted = [];
  const rejected = [];
  for (const entry of value) {
    const name = entry.trim();
    if (name.length === 0 || PATH_SEPARATOR_RE.test(name) || name.split(PATH_SEPARATOR_RE).includes("..")) {
      rejected.push(entry);
    } else {
      accepted.push(name);
    }
  }
  if (rejected.length > 0) {
    console.warn(
      `⚠️ Ignoring ${rejected.length} invalid sessionIndexExclude entr${rejected.length === 1 ? "y" : "ies"}: `
      + `${rejected.map((entry) => JSON.stringify(entry)).join(", ")}.`
      + " Entries must be first-level directory names — no path separators, no \"..\" segments, no empty values.",
    );
  }
  return accepted;
}

const DEFAULT_CONFIG = {
  lazyInitialization: false,
  memoryMode: "policy-only",
  memoryPolicyStyle: "full",
  memoryCharLimit: DEFAULT_MEMORY_CHAR_LIMIT,
  userCharLimit: DEFAULT_USER_CHAR_LIMIT,
  projectCharLimit: DEFAULT_PROJECT_CHAR_LIMIT,
  nudgeInterval: DEFAULT_NUDGE_INTERVAL,
  reviewRecentMessages: DEFAULT_REVIEW_RECENT_MESSAGES,
  reviewEnabled: true,
  reviewTransport: "direct",
  flushOnCompact: true,
  flushOnShutdown: true,
  flushMinTurns: DEFAULT_FLUSH_MIN_TURNS,
  flushRecentMessages: DEFAULT_FLUSH_RECENT_MESSAGES,
  flushCompactTimeoutMs: DEFAULT_FLUSH_COMPACT_TIMEOUT_MS,
  reviewCompletionTimeoutMs: DEFAULT_REVIEW_COMPLETION_TIMEOUT_MS,
  memoryOverflowStrategy: "auto-consolidate",
  overflowGraceMs: DEFAULT_OVERFLOW_GRACE_MS,
  autoConsolidate: true,
  correctionDetection: true,
  failureInjectionEnabled: true,
  failureInjectionMaxAgeDays: DEFAULT_FAILURE_INJECTION_MAX_AGE_DAYS,
  failureInjectionMaxEntries: DEFAULT_FAILURE_INJECTION_MAX_ENTRIES,
  consolidationChunking: DEFAULT_CONSOLIDATION_CHUNKING,
  consolidationChunkChars: DEFAULT_CONSOLIDATION_CHUNK_CHARS,
  consolidationTimeoutMs: DEFAULT_CONSOLIDATION_TIMEOUT_MS,
  usageHitTrackingEnabled: true,
  consolidationUsageSignals: true,
  autoConsolidationWarnOnFailure: true,
  nudgeToolCalls: DEFAULT_NUDGE_TOOL_CALLS,
  standingInstructionsEnabled: true,
  skillsEnabled: true,
  projectSkillsLocation: "home",
  projectsMemoryDir: DEFAULT_PROJECTS_MEMORY_DIR,
  sessionSearch: { variant: "legacy" },
  quickCheckOnOpen: true,
  sessionRetentionDays: DEFAULT_SESSION_RETENTION_DAYS,
  sessionIndexExclude: [],
  userMessageCustomTypes: [],
};

export function defaultConfigPath(cwd = process.cwd()) {
  return path.join(resolveWorkspaceMemoryDir(cwd), "hermes-memory-config.json");
}

export const DEFAULT_CONFIG_PATH = defaultConfigPath();

export function loadConfig(configPath = defaultConfigPath(), agentRoot = AGENT_ROOT) {
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf-8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ...DEFAULT_CONFIG };
      const config = { ...DEFAULT_CONFIG };
      const isNonNegativeNumber = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
      const isStringArray = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
      const oneOf = (value, list) => typeof value === "string" && list.includes(value);

      if (typeof parsed.lazyInitialization === "boolean") config.lazyInitialization = parsed.lazyInitialization;
      if (parsed.memoryMode === "policy-only" || parsed.memoryMode === "legacy-inject") config.memoryMode = parsed.memoryMode;
      if (oneOf(parsed.memoryPolicyStyle, ["full", "compact", "custom", "none"])) config.memoryPolicyStyle = parsed.memoryPolicyStyle;
      if (typeof parsed.memoryPolicyCustomText === "string") config.memoryPolicyCustomText = parsed.memoryPolicyCustomText;
      if (typeof parsed.memoryCharLimit === "number") config.memoryCharLimit = parsed.memoryCharLimit;
      if (typeof parsed.userCharLimit === "number") config.userCharLimit = parsed.userCharLimit;
      if (typeof parsed.projectCharLimit === "number") config.projectCharLimit = parsed.projectCharLimit;
      if (typeof parsed.nudgeInterval === "number") config.nudgeInterval = parsed.nudgeInterval;
      if (isNonNegativeNumber(parsed.reviewRecentMessages)) config.reviewRecentMessages = parsed.reviewRecentMessages;
      if (typeof parsed.reviewEnabled === "boolean") config.reviewEnabled = parsed.reviewEnabled;
      if (oneOf(parsed.reviewTransport, REVIEW_TRANSPORTS)) config.reviewTransport = parsed.reviewTransport;
      if (typeof parsed.flushOnCompact === "boolean") config.flushOnCompact = parsed.flushOnCompact;
      if (typeof parsed.flushOnShutdown === "boolean") config.flushOnShutdown = parsed.flushOnShutdown;
      if (typeof parsed.flushMinTurns === "number") config.flushMinTurns = parsed.flushMinTurns;
      if (isNonNegativeNumber(parsed.flushRecentMessages)) config.flushRecentMessages = parsed.flushRecentMessages;
      if (typeof parsed.flushCompactTimeoutMs === "number" && Number.isFinite(parsed.flushCompactTimeoutMs)) {
        config.flushCompactTimeoutMs = parsed.flushCompactTimeoutMs;
        if (parsed.flushCompactTimeoutMs > 0 && parsed.flushCompactTimeoutMs < DEFAULT_FLUSH_COMPACT_TIMEOUT_MS) {
          console.warn(
            `⚠️ flushCompactTimeoutMs is set to ${parsed.flushCompactTimeoutMs}ms, below the ${DEFAULT_FLUSH_COMPACT_TIMEOUT_MS}ms default.`
            + " Compact flush is one LLM turn over the conversation; local models are routinely cut off below this.",
          );
        }
      }
      const rawReviewTimeout = parsed.reviewCompletionTimeoutMs;
      if (rawReviewTimeout !== undefined) {
        const shown = typeof rawReviewTimeout === "string" ? JSON.stringify(rawReviewTimeout) : String(rawReviewTimeout);
        if (typeof rawReviewTimeout !== "number" || !Number.isFinite(rawReviewTimeout) || !Number.isInteger(rawReviewTimeout)) {
          console.warn(
            `⚠️ reviewCompletionTimeoutMs must be an integer between ${REVIEW_COMPLETION_TIMEOUT_MIN_MS} and ${REVIEW_COMPLETION_TIMEOUT_MAX_MS}ms; got ${shown}.`
            + ` Using the ${DEFAULT_REVIEW_COMPLETION_TIMEOUT_MS}ms default.`,
          );
        } else if (rawReviewTimeout < REVIEW_COMPLETION_TIMEOUT_MIN_MS) {
          config.reviewCompletionTimeoutMs = REVIEW_COMPLETION_TIMEOUT_MIN_MS;
          console.warn(`⚠️ reviewCompletionTimeoutMs is set to ${rawReviewTimeout}ms, below the ${REVIEW_COMPLETION_TIMEOUT_MIN_MS}ms minimum. Clamped to ${REVIEW_COMPLETION_TIMEOUT_MIN_MS}ms.`);
        } else if (rawReviewTimeout > REVIEW_COMPLETION_TIMEOUT_MAX_MS) {
          config.reviewCompletionTimeoutMs = REVIEW_COMPLETION_TIMEOUT_MAX_MS;
          console.warn(`⚠️ reviewCompletionTimeoutMs is set to ${rawReviewTimeout}ms, above the ${REVIEW_COMPLETION_TIMEOUT_MAX_MS}ms maximum. Clamped to ${REVIEW_COMPLETION_TIMEOUT_MAX_MS}ms.`);
        } else {
          config.reviewCompletionTimeoutMs = rawReviewTimeout;
        }
      }
      let hasLegacyAutoConsolidate = false;
      let hasMemoryOverflowStrategy = false;
      if (typeof parsed.autoConsolidate === "boolean") {
        config.autoConsolidate = parsed.autoConsolidate;
        hasLegacyAutoConsolidate = true;
      }
      if (oneOf(parsed.memoryOverflowStrategy, MEMORY_OVERFLOW_STRATEGIES)) {
        config.memoryOverflowStrategy = parsed.memoryOverflowStrategy;
        hasMemoryOverflowStrategy = true;
      }
      if (isNonNegativeNumber(parsed.overflowGraceMs)) config.overflowGraceMs = parsed.overflowGraceMs;
      if (typeof parsed.correctionDetection === "boolean") config.correctionDetection = parsed.correctionDetection;
      for (const key of ["correctionStrongPatterns", "correctionWeakPatterns", "correctionNegativePatterns", "correctionDirectiveWords"]) {
        if (isStringArray(parsed[key])) config[key] = parsed[key];
      }
      if (typeof parsed.consolidationTimeoutMs === "number") {
        config.consolidationTimeoutMs = parsed.consolidationTimeoutMs;
        if (parsed.consolidationTimeoutMs < DEFAULT_CONSOLIDATION_TIMEOUT_MS) {
          console.warn(`⚠️ consolidationTimeoutMs is set to ${parsed.consolidationTimeoutMs}ms, below the ${DEFAULT_CONSOLIDATION_TIMEOUT_MS}ms default. Consolidation spawns a child agent turn and is routinely killed mid-run at lower values.`);
        }
      }
      if (typeof parsed.consolidationChunking === "boolean") config.consolidationChunking = parsed.consolidationChunking;
      if (typeof parsed.usageHitTrackingEnabled === "boolean") config.usageHitTrackingEnabled = parsed.usageHitTrackingEnabled;
      if (typeof parsed.consolidationUsageSignals === "boolean") config.consolidationUsageSignals = parsed.consolidationUsageSignals;
      if (typeof parsed.consolidationChunkChars === "number" && Number.isFinite(parsed.consolidationChunkChars) && parsed.consolidationChunkChars >= CONSOLIDATION_CHUNK_CHARS_MIN) {
        config.consolidationChunkChars = parsed.consolidationChunkChars;
      }
      if (typeof parsed.autoConsolidationWarnOnFailure === "boolean") config.autoConsolidationWarnOnFailure = parsed.autoConsolidationWarnOnFailure;
      if (typeof parsed.failureInjectionEnabled === "boolean") config.failureInjectionEnabled = parsed.failureInjectionEnabled;
      if (typeof parsed.failureInjectionMaxAgeDays === "number") config.failureInjectionMaxAgeDays = parsed.failureInjectionMaxAgeDays;
      if (typeof parsed.failureInjectionMaxEntries === "number") config.failureInjectionMaxEntries = parsed.failureInjectionMaxEntries;
      if (typeof parsed.nudgeToolCalls === "number") config.nudgeToolCalls = parsed.nudgeToolCalls;
      if (typeof parsed.sessionRetentionDays === "number" && Number.isFinite(parsed.sessionRetentionDays) && parsed.sessionRetentionDays >= 0) {
        config.sessionRetentionDays = parsed.sessionRetentionDays;
      }
      if (typeof parsed.standingInstructionsEnabled === "boolean") config.standingInstructionsEnabled = parsed.standingInstructionsEnabled;
      if (typeof parsed.skillsEnabled === "boolean") config.skillsEnabled = parsed.skillsEnabled;
      if (isStringArray(parsed.userMessageCustomTypes)) {
        config.userMessageCustomTypes = [...new Set(parsed.userMessageCustomTypes.map((t) => t.trim()).filter(Boolean))].sort();
      }
      if (oneOf(parsed.projectSkillsLocation, PROJECT_SKILLS_LOCATIONS)) config.projectSkillsLocation = parsed.projectSkillsLocation;
      if (isStringArray(parsed.sessionIndexExclude)) {
        config.sessionIndexExclude = sanitizeSessionIndexExclude(parsed.sessionIndexExclude);
      }
      if (typeof parsed.memoryDir === "string") {
        const normalized = normalizeConfiguredMemoryDir(parsed.memoryDir, agentRoot);
        if (normalized) config.memoryDir = normalized;
      }
      if (typeof parsed.projectsMemoryDir === "string") {
        const normalized = normalizeProjectsMemoryDir(parsed.projectsMemoryDir, agentRoot);
        if (normalized) config.projectsMemoryDir = normalized;
      }
      if (typeof parsed.sessionSearch === "object" && parsed.sessionSearch !== null && oneOf(parsed.sessionSearch.variant, SESSION_SEARCH_VARIANTS)) {
        config.sessionSearch = { variant: parsed.sessionSearch.variant };
      }
      if (typeof parsed.quickCheckOnOpen === "boolean") config.quickCheckOnOpen = parsed.quickCheckOnOpen;
      if (typeof parsed.llmModelOverride === "string") {
        const trimmed = parsed.llmModelOverride.trim();
        if (trimmed) config.llmModelOverride = trimmed;
      }
      if (Array.isArray(parsed.llmModelOverride) && parsed.llmModelOverride.every((v) => typeof v === "string")) {
        const cleaned = parsed.llmModelOverride.map((s) => s.trim()).filter(Boolean);
        if (cleaned.length > 0) {
          config.llmModelOverride = cleaned[0];
          if (cleaned.length > 1) config.llmFallbackModels = cleaned.slice(1);
        }
      }
      if (isStringArray(parsed.llmFallbackModels)) {
        const cleaned = parsed.llmFallbackModels.map((s) => s.trim()).filter(Boolean);
        if (cleaned.length > 0) config.llmFallbackModels = [...new Set([...(config.llmFallbackModels ?? []), ...cleaned])];
      }
      for (const alias of ["llmModelFallbacks", "fallbackModels"]) {
        if (isStringArray(parsed[alias])) {
          const cleaned = parsed[alias].map((s) => s.trim()).filter(Boolean);
          if (cleaned.length > 0) config.llmFallbackModels = [...new Set([...(config.llmFallbackModels ?? []), ...cleaned])];
        }
      }
      if (oneOf(parsed.llmThinkingOverride, THINKING_LEVELS)) config.llmThinkingOverride = parsed.llmThinkingOverride;
      if (isStringArray(parsed.childExtensionPaths)) {
        const cleaned = [...new Set(parsed.childExtensionPaths.map((item) => item.trim()).filter(Boolean))];
        if (cleaned.length > 0) config.childExtensionPaths = cleaned;
      }
      if (hasMemoryOverflowStrategy) {
        config.autoConsolidate = config.memoryOverflowStrategy === "auto-consolidate";
      } else if (hasLegacyAutoConsolidate) {
        config.memoryOverflowStrategy = config.autoConsolidate ? "auto-consolidate" : "reject";
      }
      return config;
    }
  } catch {
    // Fall back to defaults on parse error or access issues.
  }
  return { ...DEFAULT_CONFIG };
}
