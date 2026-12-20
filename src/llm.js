/**
 * LLM completion helpers for background memory operations:
 *  - direct in-process completion through Pi's model registry / pi-ai compat
 *  - subprocess `pi -p` fallback with memory-write tools only
 *  - JSON operations extraction and application
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ENTRY_DELIMITER, DEFAULT_REVIEW_COMPLETION_TIMEOUT_MS, MEMORY_WRITE_TOOL_NAMES } from "./constants.js";
import { getMessageText } from "./types.js";

export function usesDirectTransport(config) {
  return (config.reviewTransport ?? "direct") === "direct";
}

export function resolveReviewCompletionTimeoutMs(config) {
  return config.reviewCompletionTimeoutMs ?? DEFAULT_REVIEW_COMPLETION_TIMEOUT_MS;
}

function findExactModelReferenceMatch(reference, available) {
  const trimmed = reference.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.toLowerCase();
  const canonical = available.filter((m) => `${m.provider}/${m.id}`.toLowerCase() === normalized);
  if (canonical.length === 1) return canonical[0];
  if (canonical.length > 1) return undefined;
  const slash = trimmed.indexOf("/");
  if (slash !== -1) {
    const provider = trimmed.slice(0, slash).trim().toLowerCase();
    const id = trimmed.slice(slash + 1).trim().toLowerCase();
    if (provider && id) {
      const matches = available.filter((m) => m.provider?.toLowerCase() === provider && m.id?.toLowerCase() === id);
      if (matches.length === 1) return matches[0];
    }
  }
  const idMatches = available.filter((m) => m.id?.toLowerCase() === normalized);
  return idMatches.length === 1 ? idMatches[0] : undefined;
}

function allModelOverrides(config) {
  const chain = [];
  if (config.llmModelOverride?.trim()) chain.push(config.llmModelOverride.trim());
  for (const item of config.llmFallbackModels ?? []) if (item?.trim()) chain.push(item.trim());
  return [...new Set(chain)];
}

export function resolveReviewModels(ctxModel, modelRegistry, config) {
  const chain = allModelOverrides(config);
  const available = modelRegistry?.getAll?.() ?? [];
  if (chain.length === 0) return ctxModel ? [ctxModel] : [];
  const resolved = [];
  for (const ref of chain) {
    const matched = findExactModelReferenceMatch(ref, available);
    if (matched) resolved.push(matched);
  }
  if (resolved.length === 0 && ctxModel) resolved.push(ctxModel);
  return resolved;
}

function linkAbortSignals(external, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const onAbort = () => controller.abort();
  if (external?.aborted) controller.abort();
  else external?.addEventListener("abort", onAbort, { once: true });
  if (timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
  }
  return {
    signal: controller.signal,
    dispose() {
      if (timer) clearTimeout(timer);
      external?.removeEventListener("abort", onAbort);
    },
  };
}

async function loadCompleteSimple() {
  try {
    const mod = await import("@earendil-works/pi-ai/compat");
    if (typeof mod.completeSimple === "function") return mod.completeSimple;
    if (typeof mod.default?.completeSimple === "function") return mod.default.completeSimple;
  } catch { /* optional peer not installed */ }
  return null;
}

function responseChannelText(content) {
  if (!Array.isArray(content)) return { text: typeof content === "string" ? content : "", source: "text" };
  const text = content
    .filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
  if (text.trim()) return { text, source: "text" };
  const thinking = content
    .filter((b) => b && typeof b === "object" && b.type === "thinking" && typeof b.thinking === "string" && b.redacted !== true)
    .map((b) => b.thinking)
    .join("\n");
  return { text: thinking, source: "thinking" };
}

function extractOperationsFromText(text) {
  if (!text || !text.trim()) return null;
  const trimmed = text.trim();
  const asObject = (value) => (value && typeof value === "object" && !Array.isArray(value) && Array.isArray(value.operations) ? value : null);
  if (/nothing to save/i.test(trimmed) && !trimmed.includes("{")) return { operations: [] };

  const tryParse = (candidate) => {
    try { return asObject(JSON.parse(candidate.trim())); } catch { return null; }
  };
  const direct = tryParse(trimmed);
  if (direct) return direct;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    const parsed = tryParse(fenced[1]);
    if (parsed) return parsed;
  }
  // Scan balanced objects from the end to find the final answer.
  const spans = [];
  const stack = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (escaped) { escaped = false; continue; }
    if (inString) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") stack.push(i);
    else if (ch === "}") {
      const start = stack.pop();
      if (start !== undefined) spans.push([start, i]);
    }
  }
  for (let i = spans.length - 1; i >= 0; i--) {
    const [start, end] = spans[i];
    const parsed = tryParse(trimmed.slice(start, end + 1));
    if (parsed) return parsed;
  }
  return null;
}

const CATEGORIES = new Set(["failure", "correction", "insight", "preference", "convention", "tool-quirk"]);
const TARGETS = new Set(["memory", "user", "project", "failure"]);
const ACTIONS = new Set(["add", "replace", "remove"]);

export function parseReviewOperations(text) {
  const payload = extractOperationsFromText(text);
  if (!payload) return null;
  const parsed = [];
  for (const item of payload.operations) {
    if (!item || typeof item !== "object") continue;
    if (!ACTIONS.has(item.action) || !TARGETS.has(item.target)) continue;
    const op = { action: item.action, target: item.target };
    if (typeof item.content === "string") op.content = item.content;
    if (typeof item.old_text === "string") op.old_text = item.old_text;
    if (CATEGORIES.has(item.category)) op.category = item.category;
    if (typeof item.failure_reason === "string") op.failure_reason = item.failure_reason;
    parsed.push(op);
  }
  return parsed;
}

export async function applyReviewOperations(store, projectStore, operations, options = {}) {
  if (options.requireAtomicShrink) {
    if (operations.length === 0) return { appliedCount: 0, skippedCount: 0, error: "Atomic plan requires at least one operation." };
    const target = operations[0]?.target;
    if (!target || operations.some((op) => op.target !== target)) {
      return { appliedCount: 0, skippedCount: operations.length, error: "Atomic plan must use exactly one target." };
    }
    if (options.expectedTarget && target !== options.expectedTarget) {
      return { appliedCount: 0, skippedCount: operations.length, error: `Atomic plan targeted '${target}', expected '${options.expectedTarget}'.` };
    }
    if (target === "project" && !projectStore) {
      return { appliedCount: 0, skippedCount: operations.length, error: "Project memory is unavailable." };
    }
    if (options.signal?.aborted) return { appliedCount: 0, skippedCount: operations.length, aborted: true };
    const activeStore = target === "project" ? projectStore : store;
    const memoryTarget = target === "project" ? "memory" : target;
    const mutationOperations = operations.map((op) => ({
      action: op.action,
      content: op.content,
      oldText: op.old_text,
      category: target === "failure" ? op.category ?? "failure" : op.category,
      failureReason: op.failure_reason,
      project: target === "failure" ? options.projectName ?? undefined : undefined,
    }));
    const result = await activeStore.applyMutationPlan(memoryTarget, mutationOperations, {
      requireShrink: true,
      signal: options.signal,
    });
    if (options.signal?.aborted && !result.success) return { appliedCount: 0, skippedCount: operations.length, aborted: true };
    return result.success
      ? { appliedCount: operations.length, skippedCount: 0 }
      : { appliedCount: 0, skippedCount: operations.length, error: result.error ?? "Atomic memory plan failed." };
  }

  let appliedCount = 0;
  let skippedCount = 0;
  for (let i = 0; i < operations.length; i++) {
    if (options.signal?.aborted) {
      skippedCount += operations.length - i;
      return { appliedCount, skippedCount, aborted: appliedCount === 0 };
    }
    const op = operations[i];
    if (op.target === "project" && !projectStore) { skippedCount++; continue; }
    const rawTarget = op.target;
    const memoryTarget = rawTarget === "project" ? "memory" : rawTarget;
    const activeStore = rawTarget === "project" ? projectStore : store;
    let result;
    switch (op.action) {
      case "add":
        if (!op.content?.trim()) { skippedCount++; continue; }
        if (rawTarget === "failure") {
          result = await activeStore.addFailure(op.content, {
            category: op.category ?? "failure",
            failureReason: op.failure_reason,
            project: options.projectName ?? undefined,
            signal: options.signal,
          });
        } else {
          result = await activeStore.add(memoryTarget, op.content, options.signal);
        }
        break;
      case "replace":
        if (!op.old_text || !op.content?.trim()) { skippedCount++; continue; }
        result = await activeStore.replace(memoryTarget, op.old_text, op.content, options.signal);
        break;
      case "remove":
        if (!op.old_text) { skippedCount++; continue; }
        result = await activeStore.remove(memoryTarget, op.old_text, options.signal);
        break;
      default:
        skippedCount++;
        continue;
    }
    if (result.success) appliedCount++;
    else skippedCount++;
  }
  return { appliedCount, skippedCount };
}

export async function runDirectMemoryCompletion(ctx, store, projectStore, options, projectName) {
  if (options.signal?.aborted) return { ok: false, appliedCount: 0, fallbackReason: "aborted" };
  const registry = ctx?.modelRegistry;
  const models = resolveReviewModels(ctx?.model, registry, options.config);
  if (models.length === 0) return { ok: false, appliedCount: 0, fallbackReason: "no_model", error: "No model available" };

  const completeSimple = await loadCompleteSimple();
  let lastError = "";
  for (const model of models) {
    if (options.signal?.aborted) return { ok: false, appliedCount: 0, fallbackReason: "aborted" };
    let auth = { ok: true, apiKey: undefined, headers: undefined, env: undefined };
    if (registry?.getApiKeyAndHeaders) {
      try {
        auth = await registry.getApiKeyAndHeaders(model);
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        continue;
      }
      if (!auth?.ok) {
        lastError = auth?.error ?? `No request authentication for ${model.provider}`;
        continue;
      }
    }
    const linked = linkAbortSignals(options.signal, options.timeoutMs ?? DEFAULT_REVIEW_COMPLETION_TIMEOUT_MS);
    try {
      const request = {
        systemPrompt: options.systemPrompt,
        messages: [{ role: "user", content: [{ type: "text", text: options.userPrompt }], timestamp: Date.now() }],
      };
      const completionOptions = { apiKey: auth.apiKey, headers: auth.headers, env: auth.env, signal: linked.signal };
      const thinking = options.config.llmThinkingOverride ?? (options.config.llmModelOverride ? "off" : undefined);
      if (model.reasoning && thinking && thinking !== "off") completionOptions.reasoning = thinking;
      let response;
      if (typeof registry?.streamSimple === "function") {
        response = await registry.streamSimple(model, request, completionOptions).result();
      } else if (completeSimple) {
        response = await completeSimple(model, request, completionOptions);
      } else {
        return { ok: false, appliedCount: 0, fallbackReason: "no_model", error: "No direct completion provider (pi-ai not available)" };
      }
      if (response?.stopReason === "error") {
        lastError = response.errorMessage || "provider returned an error response";
        continue;
      }
      const { text } = responseChannelText(response?.content);
      if (!text.trim()) return { ok: false, appliedCount: 0, fallbackReason: "empty_response", error: "Model returned an empty completion" };
      const operations = parseReviewOperations(text);
      if (operations === null) {
        lastError = "Model response did not contain a valid memory operations payload";
        continue;
      }
      if (operations.length === 0) {
        if (options.requireAtomicShrink) {
          return { ok: false, appliedCount: 0, fallbackReason: "empty", error: "Consolidation returned no operations" };
        }
        return { ok: true, appliedCount: 0 };
      }
      const applied = await applyReviewOperations(store, projectStore, operations, {
        requireAtomicShrink: options.requireAtomicShrink,
        expectedTarget: options.expectedTarget,
        signal: options.signal,
        projectName,
      });
      if (options.signal?.aborted || applied.aborted) return { ok: false, appliedCount: applied.appliedCount, fallbackReason: "aborted" };
      if (applied.error) {
        if (options.requireAtomicShrink) {
          lastError = applied.error;
          continue;
        }
        return { ok: true, appliedCount: applied.appliedCount, skippedCount: applied.skippedCount, error: applied.error };
      }
      return { ok: true, appliedCount: applied.appliedCount, skippedCount: applied.skippedCount };
    } catch (error) {
      if (options.signal?.aborted) return { ok: false, appliedCount: 0, fallbackReason: "aborted" };
      lastError = error instanceof Error ? error.message : String(error);
    } finally {
      linked.dispose();
    }
  }
  return { ok: false, appliedCount: 0, fallbackReason: "provider_error", error: lastError || "Direct completion failed" };
}

function ownExtensionPath() {
  try { return fileURLToPath(new URL("./index.js", import.meta.url)); } catch { return ""; }
}

function cleanChildStderr(stderr) {
  return String(stderr ?? "").replace(/\x1b\[[0-9;]*m/g, "").trim();
}

export { cleanChildStderr };

export function resolveChildPiModel(model) {
  return model?.provider && model.id ? { provider: model.provider, id: model.id } : undefined;
}

export async function runSubprocessPrompt(pi, prompt, config, options = {}) {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const args = ["-p", "--no-session"];
  const model = config.llmModelOverride?.trim() || options.model?.provider && options.model?.id
    ? (config.llmModelOverride?.trim() || `${options.model.provider}/${options.model.id}`)
    : undefined;
  if (model) args.push("--model", model);
  const thinking = config.llmThinkingOverride ?? (config.llmModelOverride ? "off" : undefined);
  if (thinking) args.push("--thinking", thinking);
  args.push("--no-extensions");
  const own = ownExtensionPath();
  if (own) args.push("-e", own);
  for (const source of config.childExtensionPaths ?? []) args.push("-e", source);
  args.push("--tools", MEMORY_WRITE_TOOL_NAMES.join(","));
  args.push("--exclude-tools", "mcp__*");

  // Pass the prompt via a private temp file where supported, otherwise argv.
  let tmpDir = null;
  let promptFile = null;
  try {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "workspace-memory-prompt-"));
    promptFile = path.join(tmpDir, "prompt.md");
    await fs.writeFile(promptFile, prompt, "utf-8");
  } catch { /* fall back to argv */ }

  if (typeof pi?.exec === "function") {
    try {
      const finalArgs = [...args, promptFile ? `@${promptFile}` : prompt];
      const result = await pi.exec("pi", finalArgs, {
        cwd: options.cwd,
        signal: options.signal,
        timeout: timeoutMs,
      });
      return {
        code: result?.code ?? 0,
        stdout: result?.stdout ?? "",
        stderr: result?.stderr ?? "",
        killed: result?.killed === true,
      };
    } catch (error) {
      return { code: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error), killed: false };
    } finally {
      if (tmpDir) fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return new Promise((resolve) => {
    const finalArgs = [...args, promptFile ? `@${promptFile}` : prompt];
    const child = spawn("pi", finalArgs, { cwd: options.cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let killed = false;
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (tmpDir) fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      resolve({ code: typeof code === "number" ? code : 1, stdout, stderr, killed });
    };
    const onAbort = () => { killed = true; child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 1500).unref?.(); };
    const timer = setTimeout(() => { killed = true; child.kill("SIGTERM"); setTimeout(() => child.kill("SIGKILL"), 1500).unref?.(); }, timeoutMs);
    timer.unref?.();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", (error) => { stderr += error.message; finish(1); });
    child.on("close", (code) => finish(code));
  });
}

export function formatConversationParts(entries, recentMessages = 0, userMessageCustomTypes = []) {
  const parts = [];
  for (const entry of entries ?? []) {
    if (typeof entry !== "object" || entry === null) continue;
    let msg;
    if (entry.type === "message") msg = entry.message;
    else if (entry.type === "custom_message" && userMessageCustomTypes.includes(entry.customType)) {
      msg = { role: "user", content: entry.content };
    }
    const text = getMessageText(msg);
    if (!text) continue;
    const role = msg?.role;
    if (role !== "user" && role !== "assistant") continue;
    parts.push(`${role === "user" ? "[USER]" : "[ASSISTANT]"}: ${text}`);
  }
  return Number.isFinite(recentMessages) && recentMessages > 0 ? parts.slice(-recentMessages) : parts;
}
