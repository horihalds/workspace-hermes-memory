import * as fs from "node:fs/promises";

function parseScalar(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch { /* fall through */ }
  }
  return trimmed;
}

const TOP_LEVEL_KEY = /^([A-Za-z0-9_.-]+)\s*:([\s\S]*)$/;
const BLOCK_SCALAR_HEADER = /^[|>][+-]?[0-9]?$/;
const INDENTED_LINE = /^\s/;

function foldLines(lines) {
  const keepBlank = lines.filter((line) => line.trim() !== "");
  if (keepBlank.length === 0) return lines.length > 0 ? "\n" : "";
  const paragraphs = [];
  let current = [];
  for (const line of lines) {
    if (line.trim() === "") {
      paragraphs.push(current.join(" "));
      current = [];
      continue;
    }
    current.push(line.trim());
  }
  paragraphs.push(current.join(" "));
  return paragraphs.join("\n");
}

function readBlockScalar(bodyLines, header) {
  const style = header[0];
  const chomp = header.slice(1).replace(/[0-9]/g, "");
  const indents = bodyLines.filter((line) => line.trim() !== "").map((line) => /^\s*/.exec(line)[0].length);
  const indent = indents.length > 0 ? Math.min(...indents) : 0;
  const dedented = bodyLines.map((line) => line.slice(Math.min(indent, line.length)));
  let value = style === "|" ? dedented.join("\n") : foldLines(dedented);
  if (chomp === "-") value = value.replace(/\n+$/, "");
  else if (chomp === "") value = value.replace(/\n*$/, "\n");
  return value;
}

function parseFrontmatterEntries(lines) {
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    const match = TOP_LEVEL_KEY.exec(lines[i]);
    if (!match) continue;
    const key = match[1].trim();
    const rawValue = match[2].trim();
    let end = i + 1;
    if (BLOCK_SCALAR_HEADER.test(rawValue)) {
      while (end < lines.length && (lines[end].trim() === "" || INDENTED_LINE.test(lines[end]))) end++;
      entries.push({ key, start: i, end, value: readBlockScalar(lines.slice(i + 1, end), rawValue) });
      i = end - 1;
      continue;
    }
    if (rawValue === "") {
      while (end < lines.length && (lines[end].trim() === "" || INDENTED_LINE.test(lines[end]))) end++;
      entries.push({ key, start: i, end, value: "" });
      i = end - 1;
      continue;
    }
    const continuation = [];
    while (end < lines.length && INDENTED_LINE.test(lines[end])) {
      continuation.push(lines[end].trim());
      end++;
    }
    const value = continuation.length > 0 ? foldLines([rawValue, ...continuation]) : parseScalar(rawValue);
    entries.push({ key, start: i, end, value });
    i = end - 1;
  }
  return entries;
}

function splitLines(block) {
  const eol = block.includes("\r\n") ? "\r\n" : "\n";
  return { lines: block.split(eol), eol };
}

export function parseFrontmatter(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)([\s\S]*)$/);
  if (!match) return { meta: {}, body: raw.replace(/\r\n/g, "\n").trim() };
  const meta = {};
  for (const entry of parseFrontmatterEntries(splitLines(match[1]).lines)) meta[entry.key] = entry.value;
  return { meta, body: match[3].replace(/\r\n/g, "\n").trim() };
}

function yamlDoubleQuoted(value) {
  return JSON.stringify(value);
}

export function rewriteFrontmatter(raw, updates, body) {
  const trimmedStart = raw.replace(/^\uFEFF/, "");
  if (!trimmedStart.startsWith("---")) {
    return { error: "Skill file has no YAML frontmatter block, so editing it would drop or invent metadata." };
  }
  const match = trimmedStart.match(/^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)([\s\S]*)$/);
  if (!match) return { error: "Skill file's YAML frontmatter block never closes, so it cannot be rewritten without guessing." };
  const { lines, eol } = splitLines(match[1]);
  const entries = parseFrontmatterEntries(lines);
  const replacements = new Map();
  const appended = [];
  for (const [key, value] of Object.entries(updates)) {
    const entry = entries.find((candidate) => candidate.key === key);
    if (value === undefined) {
      if (entry) replacements.set(entry.start, { end: entry.end, text: "" });
      continue;
    }
    if (entry && entry.value === String(value)) continue;
    const text = typeof value === "number" ? `${key}: ${value}` : `${key}: ${yamlDoubleQuoted(value)}`;
    if (entry) replacements.set(entry.start, { end: entry.end, text });
    else appended.push(text);
  }
  const rewritten = [];
  for (let i = 0; i < lines.length; i++) {
    const replacement = replacements.get(i);
    if (!replacement) { rewritten.push(lines[i]); continue; }
    if (replacement.text) rewritten.push(replacement.text);
    i = replacement.end - 1;
  }
  const frontmatter = [...rewritten, ...appended].join(eol);
  const newBody = body === undefined ? match[3] : body.replace(/\r?\n/g, eol);
  const closingEol = match[2] === "" && newBody === "" ? "" : eol;
  return { raw: `---${eol}${frontmatter}${eol}---${closingEol}${newBody}` };
}

export function formatFrontmatter(doc) {
  const lines = [
    "---",
    `name: ${yamlDoubleQuoted(doc.name)}`,
    `description: ${yamlDoubleQuoted(doc.description)}`,
    `version: ${doc.version}`,
    `created: ${yamlDoubleQuoted(doc.created)}`,
    `updated: ${yamlDoubleQuoted(doc.updated)}`,
  ];
  if (doc.displayName && doc.displayName.trim() && doc.displayName.trim() !== doc.name) {
    lines.push(`display_name: ${yamlDoubleQuoted(doc.displayName.trim())}`);
  }
  lines.push("---", doc.body);
  return lines.join("\n");
}

export function slugify(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").replace(/--+/g, "-").slice(0, 64);
}

export function today() {
  return new Date().toISOString().split("T")[0];
}

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how", "in", "into", "is", "it",
  "of", "on", "or", "that", "the", "this", "to", "use", "using", "with", "workflow", "procedure", "step",
  "steps", "guide", "skill", "skills", "repo", "project",
]);

export function tokenizeForSimilarity(input) {
  return input.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(/\s+/).map((t) => t.trim()).filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}

export function jaccardSimilarity(a, b) {
  const aSet = new Set(a);
  const bSet = new Set(b);
  if (aSet.size === 0 || bSet.size === 0) return 0;
  let intersection = 0;
  for (const token of aSet) if (bSet.has(token)) intersection++;
  const union = new Set([...aSet, ...bSet]).size;
  return union === 0 ? 0 : intersection / union;
}

export function buildSkillId(scope, slug, projectName) {
  return scope === "project" ? `project:${projectName ?? ""}:${slug}` : `global:${slug}`;
}

export function parseSkillId(skillId) {
  if (typeof skillId !== "string") return null;
  if (skillId.startsWith("global:")) return { scope: "global", slug: skillId.slice("global:".length) };
  if (skillId.startsWith("project:")) {
    const rest = skillId.slice("project:".length);
    const idx = rest.indexOf(":");
    if (idx <= 0 || idx === rest.length - 1) return null;
    return { scope: "project", projectName: rest.slice(0, idx), slug: rest.slice(idx + 1) };
  }
  return null;
}

export async function exists(filePath) {
  try { await fs.access(filePath); return true; } catch { return false; }
}
