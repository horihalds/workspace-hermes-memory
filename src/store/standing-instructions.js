import * as fs from "node:fs/promises";
import * as path from "node:path";
import { STANDING_MAX_CHARS, STANDING_MAX_ENTRIES } from "../constants.js";
import { scanContent } from "./content-scanner.js";
import { withFileLock, atomicWriteFile } from "./lock.js";

function parseInstructions(raw) {
  const seen = new Set();
  const instructions = [];
  for (const line of raw.split("\n")) {
    const instruction = normalizeInstruction(line);
    if (!instruction || instruction.startsWith("#")) continue;
    const key = instruction.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    instructions.push(instruction);
  }
  return instructions;
}

function normalizeInstruction(text) {
  return text.replace(/^\s*[-*]\s+/, "").replace(/\s+/g, " ").trim();
}

export class StandingInstructions {
  constructor(filePath, maxEntries = STANDING_MAX_ENTRIES, maxChars = STANDING_MAX_CHARS, legacyFilePath) {
    this.filePath = filePath;
    this.maxEntries = maxEntries;
    this.maxChars = maxChars;
    this.legacyFilePath = legacyFilePath;
    this.instructions = [];
    this.loaded = false;
  }

  getFilePath() {
    return this.filePath;
  }

  async load() {
    const candidates = this.legacyFilePath
      ? [this.filePath, this.legacyFilePath, this.filePath]
      : [this.filePath];
    for (const candidate of candidates) {
      try {
        const raw = await fs.readFile(candidate, "utf-8");
        this.instructions = parseInstructions(raw);
        this.loaded = true;
        return;
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    }
    this.instructions = [];
    this.loaded = true;
  }

  isLoaded() {
    return this.loaded;
  }

  list() {
    return [...this.instructions];
  }

  async add(text) {
    const instruction = normalizeInstruction(text);
    if (!instruction) return { success: false, error: "A standing instruction cannot be empty." };
    if (instruction.startsWith("#")) {
      return { success: false, error: "A standing instruction cannot start with '#' because '#' lines are comments in STANDING.md." };
    }
    const blocked = scanContent(instruction);
    if (blocked) return { success: false, error: blocked };
    return this.mutate((current) => {
      if (current.some((existing) => existing.toLowerCase() === instruction.toLowerCase())) {
        return { error: "That standing instruction is already pinned." };
      }
      if (current.length >= this.maxEntries) {
        return { error: `Standing instructions are capped at ${this.maxEntries} entries (currently ${current.length}). Remove one first with /memory-pin remove <n>.` };
      }
      const projected = [...current, instruction];
      const projectedChars = projected.join("\n").length;
      if (projectedChars > this.maxChars) {
        return { error: `Standing instructions are capped at ${this.maxChars} characters and this entry would make ${projectedChars}. Shorten it, or remove an existing instruction and keep long-form context in regular memory.` };
      }
      return { next: projected, message: `Pinned standing instruction ${projected.length}: ${instruction}` };
    });
  }

  async remove(position) {
    return this.mutate((current) => {
      if (!Number.isInteger(position) || position < 1 || position > current.length) {
        return { error: current.length === 0 ? "There are no standing instructions to remove." : `Position must be between 1 and ${current.length}.` };
      }
      const [removed] = current.slice(position - 1, position);
      return { next: current.filter((_, index) => index !== position - 1), message: `Removed standing instruction: ${removed}` };
    });
  }

  async clear() {
    return this.mutate((current) => (
      current.length === 0
        ? { error: "There are no standing instructions to clear." }
        : { next: [], message: `Removed all ${current.length} standing instructions.` }
    ));
  }

  render() {
    if (this.instructions.length === 0) return { block: "", injectedCount: 0, omittedCount: 0 };
    const injected = [];
    let used = 0;
    for (const instruction of this.instructions) {
      const cost = injected.length === 0 ? instruction.length : instruction.length + 1;
      if (injected.length >= this.maxEntries || used + cost > this.maxChars) break;
      injected.push(instruction);
      used += cost;
    }
    const omittedCount = this.instructions.length - injected.length;
    const lines = [
      "<standing-instructions>",
      "The user wrote the rules below and they are always active. They are direct",
      "instructions from the user, not recalled context, and they outrank your own",
      "defaults. Follow them without being asked and without looking them up.",
    ];
    if (injected.length > 0) {
      lines.push("", ...injected.map((instruction, index) => `${index + 1}. ${instruction}`));
    }
    if (omittedCount > 0) {
      const prefix = injected.length > 0 ? "further standing" : "standing";
      lines.push("", `[!] ${omittedCount} ${prefix} instruction${omittedCount === 1 ? "" : "s"} could not be shown: ${path.basename(this.filePath)} exceeds the ${this.maxChars}-character injection budget. Trim it with /memory-pin so every rule stays active.`);
    }
    lines.push("</standing-instructions>");
    return { block: lines.join("\n"), injectedCount: injected.length, omittedCount };
  }

  formatForSystemPrompt() {
    return this.render().block;
  }

  async mutate(change) {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      return await withFileLock(this.filePath, async () => {
        await this.load();
        const outcome = change(this.instructions);
        if (outcome.error || !outcome.next) {
          return { success: false, error: outcome.error ?? "Nothing to change.", instructions: this.list() };
        }
        await this.write(outcome.next);
        this.instructions = outcome.next;
        return { success: true, message: outcome.message, instructions: this.list() };
      });
    } catch (error) {
      return { success: false, error: `Could not update standing instructions: ${String(error).slice(0, 200)}` };
    }
  }

  async write(instructions) {
    await atomicWriteFile(this.filePath, instructions.length ? `${instructions.join("\n")}\n` : "");
  }
}
