import { SKILL_TOOL_DESCRIPTION } from "../constants.js";

function normalizeTextList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === "string").map((item) => item.trim()).filter(Boolean);
}

function formatOrderedList(items) {
  return items.map((item, index) => `${index + 1}. ${item}`).join("\n");
}

function formatBulletList(items, fallback) {
  if (items.length === 0) return `- ${fallback}`;
  return items.map((item) => `- ${item}`).join("\n");
}

function buildStructuredSkillBody(whenToUse, procedureSteps, pitfalls, verificationSteps) {
  return [
    "## When to Use",
    whenToUse,
    "",
    "## Procedure",
    formatOrderedList(procedureSteps),
    "",
    "## Pitfalls",
    formatBulletList(pitfalls, "No notable pitfalls recorded yet."),
    "",
    "## Verification",
    formatOrderedList(verificationSteps),
  ].join("\n");
}

function textResult(result) {
  return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
}

export const SKILL_MANAGE_TOOL_NAME = "skill_manage";

export function registerSkillTool(pi, store) {
  pi.registerTool({
    name: SKILL_MANAGE_TOOL_NAME,
    label: "Skill Manager",
    description: SKILL_TOOL_DESCRIPTION,
    promptSnippet: "Create, inspect, and update reusable procedures and patterns",
    promptGuidelines: [
      "Use the skill_manage tool after completing complex tasks that required trial and error.",
      "Use create for a new reusable procedure, patch to update one section, update for a full rewrite.",
      "Scope is required on create: global for transferable procedures, project for repo-specific workflows.",
      "Prefer structured fields: when_to_use, procedure_steps, pitfalls, verification_steps.",
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["create", "view", "patch", "update", "edit", "delete"] },
        name: { type: "string" },
        skill_id: { type: "string" },
        description: { type: "string" },
        scope: { type: "string", enum: ["global", "project"] },
        section: { type: "string" },
        content: { type: "string" },
        when_to_use: { type: "string" },
        procedure_steps: { type: "array", items: { type: "string" } },
        pitfalls: { type: "array", items: { type: "string" } },
        verification_steps: { type: "array", items: { type: "string" } },
      },
    },
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (ctx?.cwd && typeof store.refreshProject === "function") store.refreshProject(ctx.cwd);
      const {
        action, name, skill_id, description, scope, section, content,
        when_to_use, procedure_steps, pitfalls, verification_steps,
      } = params;
      const whenToUse = typeof when_to_use === "string" ? when_to_use.trim() : "";
      const procedureSteps = normalizeTextList(procedure_steps);
      const pitfallItems = normalizeTextList(pitfalls);
      const verificationSteps = normalizeTextList(verification_steps);
      const hasStructuredBody = Boolean(whenToUse) || procedureSteps.length > 0 || pitfallItems.length > 0 || verificationSteps.length > 0;

      const buildBodyOrError = () => {
        if (content?.trim()) return { body: content.trim() };
        if (!hasStructuredBody) return { error: "Either content or structured fields are required. Prefer when_to_use, procedure_steps, pitfalls, and verification_steps for create/update." };
        if (!whenToUse) return { error: "when_to_use is required when content is omitted." };
        if (procedureSteps.length === 0) return { error: "procedure_steps is required when content is omitted." };
        if (verificationSteps.length === 0) return { error: "verification_steps is required when content is omitted." };
        return { body: buildStructuredSkillBody(whenToUse, procedureSteps, pitfallItems, verificationSteps) };
      };

      switch (action) {
        case "create": {
          if (!name) return textResult({ success: false, error: "name is required for 'create' action." });
          if (!description) return textResult({ success: false, error: "description is required for 'create' action." });
          const built = buildBodyOrError();
          if (!built.body) return textResult({ success: false, error: built.error });
          if (!scope) return textResult({ success: false, error: "scope is required for 'create' action. Use 'global' or 'project'." });
          return textResult(await store.create(name, description, built.body, scope));
        }
        case "view": {
          if (!skill_id) {
            const index = await store.loadIndex();
            return textResult({ success: true, skills: index });
          }
          const doc = await store.loadSkill(skill_id);
          if (!doc) return textResult({ success: false, error: `Skill '${skill_id}' not found.` });
          return textResult({ success: true, ...doc });
        }
        case "patch": {
          if (!skill_id) return textResult({ success: false, error: "skill_id is required for 'patch' action." });
          if (!section) return textResult({ success: false, error: "section is required for 'patch' action." });
          const sectionKey = section.replace(/^#+\s*/, "").trim().toLowerCase();
          let patchContent = content?.trim() ?? "";
          if (sectionKey === "procedure" && procedureSteps.length > 0) patchContent = formatOrderedList(procedureSteps);
          else if (sectionKey === "pitfalls" && pitfallItems.length > 0) patchContent = formatBulletList(pitfallItems, "No notable pitfalls recorded yet.");
          else if (sectionKey === "verification" && verificationSteps.length > 0) patchContent = formatOrderedList(verificationSteps);
          else if ((sectionKey === "when to use" || sectionKey === "when_to_use") && whenToUse) patchContent = whenToUse;
          else if (!patchContent && hasStructuredBody) {
            const fields = [procedureSteps.length > 0, pitfallItems.length > 0, verificationSteps.length > 0, Boolean(whenToUse)].filter(Boolean).length;
            if (fields === 1) {
              if (procedureSteps.length > 0) patchContent = formatOrderedList(procedureSteps);
              else if (pitfallItems.length > 0) patchContent = formatBulletList(pitfallItems, "No notable pitfalls recorded yet.");
              else if (verificationSteps.length > 0) patchContent = formatOrderedList(verificationSteps);
              else patchContent = whenToUse;
            } else {
              return textResult({ success: false, error: "For patch, provide content or exactly one structured field matching the target section. Use update for multi-section rewrites." });
            }
          }
          if (!patchContent) return textResult({ success: false, error: "content or a matching structured field is required for 'patch' action." });
          return textResult(await store.patch(skill_id, section, patchContent));
        }
        case "update":
        case "edit": {
          if (!skill_id) return textResult({ success: false, error: `skill_id is required for '${action}' action.` });
          const built = buildBodyOrError();
          const nextDescription = description?.trim() || "";
          const nextBody = built.body ?? content?.trim() ?? "";
          if (!nextDescription && !nextBody) return textResult({ success: false, error: `Provide description, content, or structured fields for '${action}'.` });
          if (hasStructuredBody && !built.body) return textResult({ success: false, error: built.error });
          return textResult(await store.edit(skill_id, nextDescription, nextBody));
        }
        case "delete":
          if (!skill_id) return textResult({ success: false, error: "skill_id is required for 'delete' action." });
          return textResult(await store.delete(skill_id));
        default:
          return textResult({ success: false, error: `Unknown action '${action}'. Use: create, view, patch, update, delete` });
      }
    },
  });
}
