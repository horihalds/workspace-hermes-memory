/**
 * SkillStore — procedural memory as Pi-native SKILL.md files.
 *
 * Global skills:  <workspaceRoot>/memory/skills/<slug>/SKILL.md
 * Project skills: <workspaceRoot>/memory/projects-memory/<project>/skills/<slug>/SKILL.md
 * Repo mode:      <worktreeTop>/.agents/skills/<slug>/SKILL.md (trusted only)
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { scanContent } from "./content-scanner.js";
import { withFileLock, atomicWriteFile } from "./lock.js";
import {
  buildSkillId, exists, formatFrontmatter, jaccardSimilarity, parseFrontmatter,
  parseSkillId, rewriteFrontmatter, slugify, today, tokenizeForSimilarity,
} from "./skill-utils.js";
import { AGENT_ROOT, resolveWorkspaceMemoryDir } from "../paths.js";

const LIST_SECTIONS = new Set(["procedure", "pitfalls", "verification"]);

function normalizeSectionName(section) {
  return section.replace(/^#+\s*/, "").trim();
}

function isExactSectionHeader(line, section) {
  const heading = line.trim().match(/^##\s+(.+?)\s*$/);
  if (!heading) return false;
  return heading[1].trim().toLowerCase() === section.trim().toLowerCase();
}

function isPathInside(child, parent) {
  return child === parent || child.startsWith(parent + path.sep);
}

async function realpathNearestExisting(target) {
  const resolved = path.resolve(target);
  const missing = [];
  let current = resolved;
  for (;;) {
    try {
      const real = await fs.realpath(current);
      return missing.length === 0 ? real : path.join(real, ...missing.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function looksLikeJsonArray(content) {
  const trimmed = content.trim();
  return trimmed.startsWith("[") && trimmed.endsWith("]");
}

function looksLikeJsonObject(content) {
  const trimmed = content.trim();
  return trimmed.startsWith("{") && trimmed.endsWith("}");
}

function formatPatchList(section, items) {
  const cleaned = items.map((item) => item.trim()).filter(Boolean);
  if (cleaned.length === 0) return "";
  if (section.trim().toLowerCase() === "pitfalls") {
    return cleaned.map((item) => `- ${item.replace(/^[-*]\s+/, "")}`).join("\n");
  }
  return cleaned.map((item, index) => `${index + 1}. ${item.replace(/^\d+\.\s+/, "").replace(/^[-*]\s+/, "")}`).join("\n");
}

export function normalizeSkillPatchContent(section, rawContent) {
  const sectionName = normalizeSectionName(section);
  if (!sectionName) return { error: "section is required for patch." };
  let content = typeof rawContent === "string" ? rawContent.trim() : "";
  if (!content) return { error: "New content is required for patch. Prefer structured fields (procedure_steps, pitfalls, verification_steps, when_to_use) over free-form content." };
  if (looksLikeJsonObject(content)) return { error: "Patch content looks like a JSON object. Provide Markdown section body or a string array via structured fields." };
  if (looksLikeJsonArray(content)) {
    try {
      const parsed = JSON.parse(content);
      if (!Array.isArray(parsed)) return { error: "Patch content looks like JSON but is not a string array." };
      const items = parsed.filter((item) => typeof item === "string").map((item) => item.trim()).filter(Boolean);
      if (items.length === 0) return { error: "Patch content JSON array must contain non-empty strings." };
      const key = sectionName.toLowerCase();
      if (key === "when to use") content = items.join("\n\n");
      else if (LIST_SECTIONS.has(key)) content = formatPatchList(sectionName, items);
      else content = items.map((item) => `- ${item}`).join("\n");
    } catch {
      return { error: "Patch content looks like a JSON array but could not be parsed. Use Markdown or structured string[] fields." };
    }
  }
  if (/^#{1,6}\s+\S/m.test(content)) {
    return { error: "Patch content must not include Markdown section headers (## ...). Patch only the body of the target section." };
  }
  if (!content.trim()) return { error: "New content is required for patch." };
  return { content: content.trim() };
}

export class SkillStore {
  constructor(options = {}) {
    const agentRoot = options.agentRoot ?? AGENT_ROOT;
    const memoryDir = options.memoryDir ?? resolveWorkspaceMemoryDir();
    this.globalSkillsDir = options.globalSkillsDir ?? path.join(memoryDir, "skills");
    this.piGlobalSkillsDir = options.piGlobalSkillsDir ?? path.join(agentRoot, "skills");
    this.projectSkillsDir = options.projectSkillsDir ?? null;
    this.projectReadDirs = options.projectReadDirs ?? [];
    this.projectName = options.projectName ?? null;
    this.projectRootLabels = {};
    this.createProjectWriteRootOnStart = true;
    this.repoWriteBoundary = null;
    this.repoWriteTrusted = true;
    this.legacySkillsDir = options.legacySkillsDir ?? path.join(memoryDir, "legacy-skills");
    this.migrationSentinelPath = options.migrationSentinelPath ?? path.join(memoryDir, ".skills-migrated-to-extension-storage");
  }

  getGlobalSkillsDir() { return this.globalSkillsDir; }
  getPiGlobalSkillsDir() { return this.piGlobalSkillsDir; }
  getProjectSkillsDir() { return this.projectSkillsDir; }
  getProjectName() { return this.projectName; }

  setProjectContext(projectName, projectSkillsDir, projectReadDirs = [], options = {}) {
    this.projectName = projectName;
    this.projectSkillsDir = projectSkillsDir;
    this.projectReadDirs = projectReadDirs;
    this.projectRootLabels = options.rootLabels ?? {};
    this.createProjectWriteRootOnStart = options.createWriteRootOnStart ?? true;
    this.repoWriteBoundary = options.repoWriteRoot?.boundary ?? null;
    this.repoWriteTrusted = options.repoWriteRoot?.trusted ?? true;
  }

  async ensureDiscoveredRoots() {
    await fs.mkdir(this.globalSkillsDir, { recursive: true });
    if (this.projectSkillsDir && this.createProjectWriteRootOnStart) {
      await fs.mkdir(this.projectSkillsDir, { recursive: true });
    }
  }

  async migrateLegacySkills() {
    const result = { migrated: 0, skipped: 0, warnings: [] };
    try {
      if (await exists(this.legacySkillsDir)) {
        const files = (await fs.readdir(this.legacySkillsDir)).filter((f) => f.endsWith(".md")).sort();
        for (const file of files) {
          const legacyPath = path.join(this.legacySkillsDir, file);
          try {
            const parsed = parseFrontmatter(await fs.readFile(legacyPath, "utf-8"));
            const slug = slugify(parsed.meta.name || path.basename(file, ".md"));
            if (!slug) { result.skipped++; continue; }
            const targetPath = path.join(this.globalSkillsDir, slug, "SKILL.md");
            if (await exists(targetPath)) { result.skipped++; continue; }
            await fs.mkdir(path.dirname(targetPath), { recursive: true });
            await atomicWriteFile(targetPath, formatFrontmatter({
              name: slug,
              displayName: parsed.meta.display_name?.trim() || parsed.meta.name?.trim() || undefined,
              description: parsed.meta.description?.trim() || `Migrated legacy skill: ${slug}`,
              version: Number.parseInt(parsed.meta.version || "1", 10) || 1,
              created: parsed.meta.created || today(),
              updated: parsed.meta.updated || today(),
              body: parsed.body || `# ${slug}\n`,
            }));
            result.migrated++;
          } catch (error) {
            result.warnings.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      if (!await exists(this.migrationSentinelPath)) {
        await atomicWriteFile(this.migrationSentinelPath, `${new Date().toISOString()}\n`);
      }
    } catch (error) {
      result.warnings.push(`Skill migration did not complete: ${error instanceof Error ? error.message : String(error)}`);
    }
    return result;
  }

  private_isRepoWriteRoot(targetPath) {
    if (!this.repoWriteBoundary) return false;
    return isPathInside(path.resolve(targetPath), path.resolve(this.repoWriteBoundary));
  }

  untrustedRepoRefusal() {
    if (this.repoWriteBoundary && !this.repoWriteTrusted) {
      return "Project skills in this repository are unavailable because Pi reports the project as untrusted. Trust the project or set projectSkillsLocation to \"home\".";
    }
    return null;
  }

  getScopeRoot(scope) {
    if (scope === "global") return this.globalSkillsDir;
    return this.projectSkillsDir;
  }

  resolveScope(scope) {
    if (scope === "global" || scope === "project") return scope;
    return "global";
  }

  collectLocations(scope) {
    const locations = [];
    const pushRoot = (root, locationScope, projectName) => {
      if (!root) return;
      locations.push({ root: path.resolve(root), scope: locationScope, projectName });
    };
    if (!scope || scope === "global") pushRoot(this.globalSkillsDir, "global", null);
    if ((!scope || scope === "project") && this.projectName && this.projectSkillsDir) {
      if (this.repoWriteBoundary && path.resolve(this.projectSkillsDir).startsWith(path.resolve(this.repoWriteBoundary)) && !this.repoWriteTrusted) {
        // Untrusted repo root is withheld from reads too.
      } else {
        pushRoot(this.projectSkillsDir, "project", this.projectName);
      }
      for (const readDir of this.projectReadDirs) {
        if (this.repoWriteBoundary && path.resolve(readDir).startsWith(path.resolve(this.repoWriteBoundary)) && !this.repoWriteTrusted) continue;
        pushRoot(readDir, "project", this.projectName);
      }
    }
    return locations;
  }

  async readLocation(location, slug) {
    const filePath = path.join(location.root, slug, "SKILL.md");
    let raw;
    try { raw = await fs.readFile(filePath, "utf-8"); } catch { return null; }
    const parsed = parseFrontmatter(raw);
    const skillId = buildSkillId(location.scope, slug, location.projectName);
    const description = parsed.meta.description?.trim() || "";
    return {
      skillId,
      scope: location.scope,
      fileName: "SKILL.md",
      path: filePath,
      projectName: location.projectName ?? undefined,
      name: slug,
      displayName: parsed.meta.display_name?.trim() || parsed.meta.name?.trim() || undefined,
      description,
      created: parsed.meta.created || today(),
      updated: parsed.meta.updated || today(),
      body: parsed.body,
      version: Number.parseInt(parsed.meta.version || "1", 10) || 1,
    };
  }

  toIndex(doc) {
    return {
      skillId: doc.skillId, scope: doc.scope, fileName: doc.fileName, path: doc.path,
      projectName: doc.projectName, name: doc.name, displayName: doc.displayName,
      description: doc.description, created: doc.created, updated: doc.updated,
    };
  }

  async listSlugs(root) {
    let entries;
    try { entries = await fs.readdir(root, { withFileTypes: true }); } catch { return []; }
    const slugs = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (await exists(path.join(root, entry.name, "SKILL.md"))) slugs.push(entry.name);
    }
    return slugs.sort();
  }

  async loadIndex(scope) {
    const locations = this.collectLocations(scope);
    const skills = [];
    const seen = new Set();
    for (const location of locations) {
      for (const slug of await this.listSlugs(location.root)) {
        const skillId = buildSkillId(location.scope, slug, location.projectName);
        if (seen.has(skillId)) continue;
        seen.add(skillId);
        const doc = await this.readLocation(location, slug);
        if (doc) skills.push(this.toIndex(doc));
      }
    }
    return skills.sort((a, b) => {
      if (a.updated !== b.updated) return b.updated.localeCompare(a.updated);
      if (a.created !== b.created) return b.created.localeCompare(a.created);
      if (a.scope !== b.scope) return a.scope.localeCompare(b.scope);
      return (a.displayName || a.name).localeCompare(b.displayName || b.name);
    });
  }

  async findLocationById(skillId) {
    const parsed = parseSkillId(skillId);
    if (!parsed) return null;
    if (parsed.scope === "project" && this.projectName && parsed.projectName !== this.projectName) return null;
    const locations = this.collectLocations(parsed.scope);
    for (const location of locations) {
      if (parsed.scope === "project" && location.projectName !== parsed.projectName) continue;
      if (await exists(path.join(location.root, parsed.slug, "SKILL.md"))) {
        return { location, slug: parsed.slug };
      }
    }
    return null;
  }

  async loadSkill(skillId) {
    const found = await this.findLocationById(skillId);
    if (!found) return null;
    return this.readLocation(found.location, found.slug);
  }

  async findSimilarGlobalSkillIds(slug, description) {
    const nameTokens = tokenizeForSimilarity(slug);
    const descTokens = tokenizeForSimilarity(description);
    const similar = [];
    for (const skill of await this.loadIndex("global")) {
      const nameSim = jaccardSimilarity(nameTokens, tokenizeForSimilarity(skill.name));
      const descSim = jaccardSimilarity(descTokens, tokenizeForSimilarity(skill.description));
      if (nameSim >= 0.5 && descSim >= 0.4) similar.push(skill.skillId);
    }
    return similar;
  }

  async findNameCollisionGlobalSkillIds(slug, description) {
    const nameTokens = tokenizeForSimilarity(slug);
    const descTokens = tokenizeForSimilarity(description);
    const collisions = [];
    for (const skill of await this.loadIndex("global")) {
      const nameSim = jaccardSimilarity(nameTokens, tokenizeForSimilarity(skill.name));
      const descSim = jaccardSimilarity(descTokens, tokenizeForSimilarity(skill.description));
      if (nameSim >= 0.5 && descSim < 0.4) collisions.push(skill.skillId);
    }
    return collisions;
  }

  async findShadowingPiGlobalSkill(slug) {
    if (path.resolve(this.piGlobalSkillsDir) === path.resolve(this.globalSkillsDir)) return null;
    const candidate = path.join(this.piGlobalSkillsDir, slug, "SKILL.md");
    return await exists(candidate) ? candidate : null;
  }

  async prepareWriteDirectory(root, slug) {
    const targetDir = path.join(root, slug);
    try {
      const stat = await fs.lstat(targetDir);
      if (stat.isSymbolicLink()) return { error: `${targetDir} is a symlink` };
      return { error: `${targetDir} already exists` };
    } catch (error) {
      if (error?.code !== "ENOENT") return { error: String(error) };
    }
    const rootReal = await realpathNearestExisting(root);
    const targetReal = await realpathNearestExisting(targetDir);
    if (!isPathInside(targetReal, rootReal)) return { error: "destination escapes its skill root" };
    await fs.mkdir(targetDir, { recursive: true });
    return { dir: targetDir };
  }

  async create(name, description, body, scope) {
    name = name.trim();
    description = description.trim();
    body = body.trim();
    if (!name) return { success: false, error: "Skill name is required." };
    if (!description) return { success: false, error: "Skill description is required." };
    if (!body) return { success: false, error: "Skill body is required." };
    const scanError = scanContent(`${name} ${description} ${body}`);
    if (scanError) return { success: false, error: scanError };
    const slug = slugify(name);
    if (!slug) return { success: false, error: "Skill name produces empty slug." };
    const resolvedScope = this.resolveScope(scope);
    const root = this.getScopeRoot(resolvedScope);
    if (!root) return { success: false, error: "Project skills require an active project." };
    const skillId = buildSkillId(resolvedScope, slug, this.projectName);
    if (resolvedScope === "project") {
      const untrusted = this.untrustedRepoRefusal();
      if (untrusted) return { success: false, error: untrusted };
    }
    try {
      return await withFileLock(path.join(root, `.create-${slug}.skill`), async () => {
        const existing = await this.findLocationById(skillId);
        if (existing) return { success: false, error: `Skill '${skillId}' already exists. Use patch or update instead.`, conflictType: "duplicate", skillId };
        if (resolvedScope === "global") {
          const similar = await this.findSimilarGlobalSkillIds(slug, description);
          if (similar.length > 0) {
            return { success: false, error: `A similar global skill already exists (${similar[0]}). Enhance the existing skill with 'patch' or 'update' instead of creating a duplicate.`, conflictType: "similar", similarSkillIds: similar, suggestedAction: "patch" };
          }
          const collisions = await this.findNameCollisionGlobalSkillIds(slug, description);
          if (collisions.length > 0) {
            return { success: false, error: `A near-name global skill already exists (${collisions[0]}) but with different intent. Use a clearer name or update the existing skill.`, conflictType: "name-collision", similarSkillIds: collisions, suggestedAction: "rename" };
          }
          const shadowed = await this.findShadowingPiGlobalSkill(slug);
          if (shadowed) {
            return { success: false, error: `Pi already loads a global skill named '${slug}' from ${shadowed}. Choose a different name, or edit ${shadowed} directly.`, conflictType: "name-collision", suggestedAction: "rename" };
          }
        }
        const prepared = await this.prepareWriteDirectory(root, slug);
        if (prepared.error) return { success: false, error: `Cannot create '${slug}' as a ${resolvedScope} skill: ${prepared.error}. Remove or rename it before saving a skill there.`, conflictType: "duplicate" };
        const targetPath = path.join(prepared.dir, "SKILL.md");
        const stamp = today();
        await atomicWriteFile(targetPath, formatFrontmatter({
          name: slug, displayName: name, description, version: 1, created: stamp, updated: stamp, body,
        }));
        return { success: true, message: `Skill '${name}' created as a ${resolvedScope} skill.`, fileName: "SKILL.md", skillId, scope: resolvedScope, path: targetPath };
      });
    } catch (error) {
      return { success: false, error: `Could not create skill '${skillId}': ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  async rewriteSkillFile(doc, updates, body) {
    let raw;
    try { raw = await fs.readFile(doc.path, "utf-8"); } catch (error) {
      return { error: `Cannot read ${doc.path}: ${error instanceof Error ? error.message : String(error)}` };
    }
    const rewritten = rewriteFrontmatter(raw, { created: doc.created, ...updates }, body);
    if (rewritten.error) {
      if (raw.replace(/^\uFEFF/, "").trimStart().startsWith("---")) return { error: `${rewritten.error} Refusing to rewrite ${doc.path}.` };
      await atomicWriteFile(doc.path, formatFrontmatter({
        name: doc.name,
        displayName: doc.displayName,
        description: typeof updates.description === "string" ? updates.description : doc.description,
        version: typeof updates.version === "number" ? updates.version : doc.version,
        created: doc.created,
        updated: typeof updates.updated === "string" ? updates.updated : doc.updated,
        body,
      }));
      return { path: doc.path };
    }
    await atomicWriteFile(doc.path, rewritten.raw);
    return { path: doc.path };
  }

  async patch(skillId, section, newContent) {
    const sectionName = normalizeSectionName(section);
    if (!sectionName) return { success: false, error: "section is required for patch." };
    const normalized = normalizeSkillPatchContent(sectionName, newContent);
    if (normalized.error) return { success: false, error: normalized.error };
    const content = normalized.content;
    const scanError = scanContent(content);
    if (scanError) return { success: false, error: scanError };
    return this.withLockedMutableSkill(skillId, async (doc) => {
      const sectionHeader = `## ${sectionName}`;
      const lines = doc.body.split("\n");
      let found = false;
      const result = [];
      for (let i = 0; i < lines.length; i++) {
        if (isExactSectionHeader(lines[i], sectionName)) {
          result.push(sectionHeader, ...content.split("\n"));
          found = true;
          i++;
          while (i < lines.length && !lines[i].trim().startsWith("## ")) i++;
          if (i < lines.length) result.push(lines[i]);
        } else {
          result.push(lines[i]);
        }
      }
      if (!found) {
        if (result.length > 0 && result[result.length - 1] !== "") result.push("");
        result.push(sectionHeader, ...content.split("\n"));
      }
      const written = await this.rewriteSkillFile(doc, { version: doc.version + 1, updated: today() }, result.join("\n").trim());
      if (written.error) return { success: false, error: written.error };
      return { success: true, message: `Skill '${doc.displayName || doc.name}' section '${sectionName}' updated.`, fileName: doc.fileName, skillId: doc.skillId, scope: doc.scope, path: doc.path };
    });
  }

  async edit(skillId, description, body) {
    description = description.trim();
    body = body.trim();
    if (!description && !body) return { success: false, error: "At least one of description or body is required." };
    return this.withLockedMutableSkill(skillId, async (doc) => {
      const newDescription = description || doc.description;
      const newBody = body || doc.body;
      const scanError = scanContent(`${newDescription} ${newBody}`);
      if (scanError) return { success: false, error: scanError };
      const written = await this.rewriteSkillFile(doc, { description: newDescription, version: doc.version + 1, updated: today() }, newBody);
      if (written.error) return { success: false, error: written.error };
      return { success: true, message: `Skill '${doc.displayName || doc.name}' updated.`, fileName: doc.fileName, skillId: doc.skillId, scope: doc.scope, path: doc.path };
    });
  }

  async delete(skillId) {
    return this.withLockedMutableSkill(skillId, async (doc) => {
      await fs.unlink(doc.path);
      try { await fs.rmdir(path.dirname(doc.path)); } catch { /* not empty or absent */ }
      return { success: true, message: `Skill '${doc.displayName || doc.name}' deleted.`, fileName: doc.fileName, skillId: doc.skillId, scope: doc.scope, path: doc.path };
    });
  }

  async move(skillId, targetScope) {
    const found = await this.findLocationById(skillId);
    if (!found) return { success: false, error: `Skill '${skillId}' not found.` };
    const doc = await this.readLocation(found.location, found.slug);
    if (!doc) return { success: false, error: `Skill '${skillId}' not found.` };
    const parsed = parseSkillId(skillId);
    if (!parsed) return { success: false, error: `Skill '${skillId}' is invalid.` };
    if (doc.scope === targetScope) {
      return { success: true, message: `Skill '${doc.displayName || doc.name}' is already ${targetScope}.`, fileName: doc.fileName, skillId: doc.skillId, scope: doc.scope, path: doc.path };
    }
    if (targetScope === "project") {
      const untrusted = this.untrustedRepoRefusal();
      if (untrusted) return { success: false, error: untrusted };
    }
    if (this.repoWriteBoundary && this.private_isRepoWriteRoot(doc.path) && !this.repoWriteTrusted) {
      return { success: false, error: this.untrustedRepoRefusal() };
    }
    const targetRoot = this.getScopeRoot(targetScope);
    if (!targetRoot) return { success: false, error: "Project skills require an active project." };
    const targetSkillId = buildSkillId(targetScope, parsed.slug, this.projectName);
    const existing = await this.findLocationById(targetSkillId);
    if (existing) return { success: false, error: `Cannot move '${doc.displayName || doc.name}' to ${targetScope}: ${targetSkillId} already exists at ${existing.location.root}.`, conflictType: "scope-conflict", similarSkillIds: [targetSkillId], suggestedAction: "update" };
    if (targetScope === "global") {
      const similar = await this.findSimilarGlobalSkillIds(parsed.slug, doc.description);
      if (similar.length > 0) return { success: false, error: `Cannot move '${doc.displayName || doc.name}' to global: a similar global skill already exists (${similar[0]}).`, conflictType: "similar", similarSkillIds: similar, suggestedAction: "patch" };
    }
    const prepared = await this.prepareWriteDirectory(targetRoot, parsed.slug);
    if (prepared.error) return { success: false, error: `Cannot move '${doc.displayName || doc.name}' to ${targetScope}: ${prepared.error}. Remove or rename it first.`, conflictType: "scope-conflict" };
    const targetPath = path.join(prepared.dir, "SKILL.md");
    try {
      await atomicWriteFile(targetPath, formatFrontmatter({
        name: doc.name, displayName: doc.displayName, description: doc.description,
        version: doc.version, created: doc.created, updated: today(), body: doc.body,
      }));
      await fs.unlink(doc.path);
      try { await fs.rmdir(path.dirname(doc.path)); } catch { /* ignore */ }
      return { success: true, message: `Skill '${doc.displayName || doc.name}' moved to ${targetScope}.`, fileName: "SKILL.md", skillId: targetSkillId, scope: targetScope, path: targetPath };
    } catch (error) {
      return { success: false, error: `Could not move skill '${skillId}': ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  async withLockedMutableSkill(skillId, mutate) {
    const found = await this.findLocationById(skillId);
    if (!found) return { success: false, error: `Skill '${skillId}' not found.` };
    const pinned = { projectName: this.projectName, projectSkillsDir: this.projectSkillsDir };
    try {
      return await withFileLock(path.join(found.location.root, found.slug, "SKILL.md"), async () => {
        if (pinned.projectName !== this.projectName || pinned.projectSkillsDir !== this.projectSkillsDir) {
          return { success: false, error: `Project context changed while updating '${skillId}'; retry.` };
        }
        if (this.repoWriteBoundary && this.private_isRepoWriteRoot(path.join(found.location.root, found.slug, "SKILL.md")) && !this.repoWriteTrusted) {
          return { success: false, error: this.untrustedRepoRefusal() };
        }
        const doc = await this.readLocation(found.location, found.slug);
        if (!doc) return { success: false, error: `Skill '${skillId}' not found.` };
        return mutate(doc);
      });
    } catch (error) {
      return { success: false, error: `Could not update skill '${skillId}': ${error instanceof Error ? error.message : String(error)}` };
    }
  }
}
