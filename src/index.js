/**
 * Workspace Hermes Memory — standalone Pi extension.
 *
 * Reimplements the pi-hermes-memory feature set with zero runtime
 * dependencies and one deliberate storage change: every memory artifact
 * (SQLite database, Markdown memory files, standing instructions, skills, and
 * project memory) lives under `<workspaceRoot>/memory/` (the root of the active
 * workspace / Git checkout), never in the Pi agent directory.
 */
import * as path from "node:path";
import * as fs from "node:fs";
import { loadConfig } from "./config.js";
import {
  AGENT_ROOT,
  resolveGlobalMemoryDir,
  resolveProjectsRoot,
  resolveSessionsDir,
  resolveWorkspaceMemoryDir,
  resolveWorkspaceRoot,
} from "./paths.js";
import { MemoryStore } from "./store/memory-store.js";
import { DatabaseManager } from "./store/db.js";
import { SkillStore } from "./store/skill-store.js";
import { StandingInstructions } from "./store/standing-instructions.js";
import { buildPromptContext } from "./prompt-context.js";
import { detectProject, detectProjectSkills } from "./project.js";
import { migrateLegacyDatabase, migrateThenSyncMarkdownMemories } from "./maintenance.js";
import { pruneOldSessions, indexLiveSession, indexSessionFromFile, getSessionStats } from "./store/session-indexer.js";
import { indexAllSessionsAsync, retentionCutoffMs } from "./store/session-indexer.js";
import { registerMemoryTool } from "./tools/memory-tool.js";
import { registerMemorySearchTool } from "./tools/memory-search-tool.js";
import { registerSessionSearchTool } from "./tools/session-search-tool.js";
import { registerSkillTool } from "./tools/skill-tool.js";
import {
  setupBackgroundReview,
  setupSessionFlush,
  setupCorrectionDetector,
  registerConsolidateCommand,
  registerInsightsCommand,
  registerSkillsCommand,
  registerInterviewCommand,
  registerSwitchProjectCommand,
  registerIndexSessionsCommand,
  registerSyncMarkdownCommand,
  registerPreviewContextCommand,
  registerStandingPinCommand,
  registerLearnMemoryCommand,
  triggerConsolidation,
} from "./handlers.js";
import { STANDING_FILE, MEMORY_FILE, DATABASE_CLOSED_MESSAGE } from "./constants.js";

function isProjectTrusted(ctx) {
  const probe = ctx?.isProjectTrusted;
  return typeof probe === "function" ? Boolean(probe.call(ctx)) : false;
}

function isMemoryChildProcess(env = process.env) {
  return env.PI_HERMES_MEMORY_CHILD === "1";
}

export function resolveProjectSkillDiscovery(skillStore, projectsMemoryDir, cwd, location = "home", trusted = false, storageRoot) {
  const detected = detectProjectSkills(projectsMemoryDir, cwd, storageRoot);
  const repoSkillsDir = location === "repo" ? detected.repoSkillsDir : null;
  const projectRoots = [];
  if (repoSkillsDir) projectRoots.push(repoSkillsDir);
  if (detected.skillsDir) projectRoots.push(detected.skillsDir);
  const writeDir = projectRoots[0] ?? null;
  const readDirs = projectRoots.slice(1);
  const rootLabels = {};
  if (repoSkillsDir) rootLabels[path.resolve(repoSkillsDir)] = "the repo's .agents/skills root";
  if (detected.skillsDir) rootLabels[path.resolve(detected.skillsDir)] = "the workspace memory projects store";
  skillStore.setProjectContext(detected.name, writeDir, readDirs, {
    rootLabels,
    createWriteRootOnStart: !repoSkillsDir,
    repoWriteRoot: repoSkillsDir && detected.worktreeTop ? { boundary: detected.worktreeTop, trusted } : null,
  });
  const skillPaths = [skillStore.getGlobalSkillsDir()];
  if (detected.skillsDir) skillPaths.push(detected.skillsDir);
  return { skillPaths, detected };
}

export default function registerWorkspaceHermesMemory(pi) {
  if (!pi || typeof pi.on !== "function") return;
  const config = loadConfig();
  const agentRoot = AGENT_ROOT;
  const sessionsDir = resolveSessionsDir(agentRoot);

  let workspaceRoot = resolveWorkspaceRoot(process.cwd());
  let globalDir = resolveWorkspaceMemoryDir(process.cwd());

  const store = new MemoryStore({ ...config, memoryDir: globalDir });
  const standingStore = config.standingInstructionsEnabled !== false
    ? new StandingInstructions(path.join(globalDir, STANDING_FILE))
    : null;

  const skillStore = new SkillStore({
    agentRoot,
    memoryDir: globalDir,
    globalSkillsDir: path.join(globalDir, "skills"),
    piGlobalSkillsDir: path.join(agentRoot, "skills"),
    projectSkillsDir: null,
    projectName: null,
    legacySkillsDir: path.join(globalDir, "legacy-skills"),
    migrationSentinelPath: path.join(globalDir, ".skills-migrated-to-extension-storage"),
  });

  const dbManager = new DatabaseManager(process.cwd(), { userMessageCustomTypes: config.userMessageCustomTypes });
  dbManager.setQuickCheckOnOpen(config.quickCheckOnOpen ?? true);

  let sessionContext;
  let projectStore = null;
  let projectName = "";
  let projectMemoryDir = null;
  let initialized = false;
  let initializing = null;
  let databaseClosed = false;
  const projectStoreRef = () => projectStore;
  const projectNameRef = () => projectName;

  const bindWorkspacePaths = (cwd) => {
    if (!cwd) return false;
    const nextWorkspaceRoot = resolveWorkspaceRoot(cwd);
    const nextGlobalDir = resolveWorkspaceMemoryDir(cwd);
    if (nextWorkspaceRoot === workspaceRoot && nextGlobalDir === globalDir) return false;
    workspaceRoot = nextWorkspaceRoot;
    globalDir = nextGlobalDir;
    store.config.memoryDir = globalDir;
    if (standingStore) {
      standingStore.filePath = path.join(globalDir, STANDING_FILE);
      standingStore.legacyFilePath = undefined;
      standingStore.loaded = false;
    }
    skillStore.globalSkillsDir = path.join(globalDir, "skills");
    skillStore.legacySkillsDir = path.join(globalDir, "legacy-skills");
    skillStore.migrationSentinelPath = path.join(globalDir, ".skills-migrated-to-extension-storage");
    initialized = false;
    return true;
  };

  const bindProjectFromCwd = async (cwd) => {
    if (!cwd) return;
    const next = detectProject(config.projectsMemoryDir, cwd, globalDir);
    const nextMemoryDir = next.memoryDir ?? null;
    if (nextMemoryDir !== projectMemoryDir) {
      projectMemoryDir = nextMemoryDir;
      if (nextMemoryDir) {
        projectStore = new MemoryStore({
          ...config,
          memoryCharLimit: config.projectCharLimit ?? config.memoryCharLimit,
          memoryDir: nextMemoryDir,
        });
        configureProjectStore(projectStore);
        configureMemoryToolProjectStore(projectStore);
        await projectStore.loadFromDisk();
      } else {
        projectStore = null;
        configureProjectStore(null);
        configureMemoryToolProjectStore(null);
      }
    }
    projectName = next.name ?? "";
  };

  const refreshSkillProjectContext = (cwd, trusted = true) => {
    const discovered = resolveProjectSkillDiscovery(
      skillStore, config.projectsMemoryDir, cwd, config.projectSkillsLocation, trusted, globalDir,
    );
    return discovered;
  };

  skillStore.refreshProject = (cwd) => {
    refreshSkillProjectContext(cwd, isProjectTrusted(sessionContext));
  };

  let configureProjectStore = () => {};
  let configureMemoryToolProjectStore = () => {};

  const runAutoConsolidation = async (target, targetStore, toolTarget, signal) => {
    const result = await triggerConsolidation(
      pi, targetStore, target, signal, config.consolidationTimeoutMs,
      toolTarget, config, null, dbManager, toolTarget === "project" ? projectNameRef() : null,
    );
    if (result.deferred) {
      console.info(`⏳ Auto-consolidation for '${toolTarget}' deferred: ${result.error ?? "another session holds the consolidation lock"}`);
    } else if (config.autoConsolidationWarnOnFailure !== false && (!result.consolidated || result.partial)) {
      console.warn(`⚠️ Auto-consolidation ${result.partial ? "partially " : ""}failed for '${toolTarget}': ${result.error ?? "no reason reported"}`);
    }
    return result;
  };

  store.setConsolidator((target, signal) => runAutoConsolidation(target, store, target, signal));
  configureProjectStore = (candidate) => {
    if (!candidate) return;
    candidate.setConsolidator((target, signal) =>
      runAutoConsolidation(target, candidate, target === "memory" ? "project" : target, signal));
  };
  configureProjectStore(projectStore);

  const ensureInitialized = async (ctx) => {
    if (initialized) return;
    if (initializing) return initializing;
    initializing = (async () => {
      const cwd = ctx?.cwd ?? process.cwd();
      bindWorkspacePaths(cwd);
      migrateLegacyDatabase(null, workspaceRoot);
      dbManager.setWorkspace(cwd);
      dbManager.setOpenGuard(() => {
        if (databaseClosed) throw new Error(DATABASE_CLOSED_MESSAGE);
      });
      if (standingStore && !standingStore.isLoaded()) await standingStore.load();
      await bindProjectFromCwd(cwd);
      try {
        await migrateThenSyncMarkdownMemories(
          dbManager,
          null,
          globalDir,
          config.projectsMemoryDir,
          globalDir,
          { onlyProjects: projectName ? [projectName] : [] },
        );
      } catch (error) {
        if (config.lazyInitialization && config.memoryMode !== "policy-only") throw error;
      }
      await store.loadFromDisk();
      if (projectStore) await projectStore.loadFromDisk();
      try {
        if (config.sessionRetentionDays > 0) {
          const pruned = pruneOldSessions(dbManager, config.sessionRetentionDays);
          if (pruned.sessionsRemoved > 0) {
            console.info(`🧠 Pruned ${pruned.sessionsRemoved} old session(s) (> ${config.sessionRetentionDays} days old)`);
          }
        }
      } catch (error) {
        console.warn(`⚠️ Session pruning failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      initialized = true;
      // Deferred incremental session backfill (bounded pass).
      setTimeout(() => {
        if (databaseClosed) return;
        indexAllSessionsAsync(
          dbManager, sessionsDir, undefined,
          retentionCutoffMs(config.sessionRetentionDays), config.sessionIndexExclude,
          { maxFilesToIndex: 50 },
        ).catch((error) => console.warn(`⚠️ Session backfill failed: ${error instanceof Error ? error.message : String(error)}`));
      }, 0).unref?.();
    })().finally(() => { initializing = null; });
    return initializing;
  };

  const ensureReady = async (ctx) => {
    if (!initialized) await ensureInitialized(ctx);
  };

  const bindFromCtx = async (ctx) => {
    if (ctx?.cwd) {
      bindWorkspacePaths(ctx.cwd);
      dbManager.setWorkspace(ctx.cwd);
      await ensureReady(ctx);
      await bindProjectFromCwd(ctx.cwd);
    }
  };

  // ── session lifecycle ──────────────────────────────────────────────
  pi.on("session_start", async (_event, ctx) => {
    sessionContext = ctx;
    if (ctx?.cwd) bindWorkspacePaths(ctx.cwd);
    const lazy = config.lazyInitialization === true && config.memoryMode === "policy-only";
    if (standingStore) await standingStore.load();
    if (!lazy) await ensureReady(ctx);
    refreshSkillProjectContext(ctx?.cwd, isProjectTrusted(ctx));
    if (config.skillsEnabled) {
      await skillStore.migrateLegacySkills();
      await skillStore.ensureDiscoveredRoots();
    }
  });

  if (config.skillsEnabled) {
    pi.on("resources_discover", async (event, ctx) => {
      const discovered = resolveProjectSkillDiscovery(
        skillStore, config.projectsMemoryDir, event?.cwd, config.projectSkillsLocation, isProjectTrusted(ctx), globalDir,
      );
      return { skillPaths: discovered.skillPaths };
    });
  }

  pi.on("before_agent_start", async (event, ctx) => {
    if (ctx?.cwd) bindWorkspacePaths(ctx.cwd);
    if (ctx?.cwd && !initialized && config.memoryMode !== "policy-only") await ensureReady(ctx);
    const promptContext = await buildPromptContext(
      config, store, projectStoreRef(), projectNameRef(), standingStore, isMemoryChildProcess(),
    );
    if (!promptContext) return;
    const promptOptions = event?.systemPromptOptions;
    if (promptOptions && "sections" in promptOptions) {
      promptOptions.appendSystemPrompt = [promptOptions.appendSystemPrompt, promptContext].filter(Boolean).join("\n\n");
      return;
    }
    return { systemPrompt: `${event?.systemPrompt ?? ""}\n\n${promptContext}` };
  });

  // ── tools ──────────────────────────────────────────────────────────
  configureMemoryToolProjectStore = registerMemoryTool(
    pi, store, projectStoreRef, dbManager, projectNameRef,
    async (cwd) => { await bindFromCtx({ cwd }); },
  );
  configureMemoryToolProjectStore(projectStore);

  if (config.skillsEnabled) registerSkillTool(pi, skillStore);
  setupBackgroundReview(pi, store, projectStoreRef, config, { dbManager, projectName: projectNameRef, ensureMemoryReady: ensureReady });
  setupSessionFlush(pi, store, projectStoreRef, config, dbManager, projectNameRef, { ensureMemoryReady: ensureReady });
  configureProjectStore(projectStore);
  registerConsolidateCommand(pi, store, config, projectStoreRef, projectNameRef, dbManager);
  setupCorrectionDetector(pi, store, projectStoreRef, config, dbManager, projectNameRef, { ensureMemoryReady: ensureReady });
  registerInsightsCommand(pi, store, projectStoreRef, projectNameRef, dbManager);
  if (config.skillsEnabled) registerSkillsCommand(pi, skillStore, config);
  else registerSkillsCommand(pi, skillStore, config);
  registerInterviewCommand(pi, store);
  registerSwitchProjectCommand(pi, config);
  registerLearnMemoryCommand(pi);
  registerSyncMarkdownCommand(pi, dbManager, (cwd) => resolveWorkspaceMemoryDir(cwd ?? process.cwd()), config.projectsMemoryDir);
  registerPreviewContextCommand(pi, store, projectStoreRef, projectNameRef, config, standingStore);
  if (standingStore) registerStandingPinCommand(pi, standingStore);
  registerSessionSearchTool(pi, dbManager, config.sessionSearch ?? { variant: "legacy" }, { sessionsDir });
  registerMemorySearchTool(pi, dbManager, { usageTrackingEnabled: config.usageHitTrackingEnabled });
  registerIndexSessionsCommand(pi, config, dbManager, sessionsDir);

  // ── live indexing ──────────────────────────────────────────────────
  let liveTimer = null;
  pi.on("message_end", async (_event, ctx) => {
    if (databaseClosed) return;
    if (config.lazyInitialization === true && config.memoryMode === "policy-only" && !initialized) return;
    if (liveTimer) clearTimeout(liveTimer);
    liveTimer = setTimeout(() => {
      liveTimer = null;
      if (databaseClosed) return;
      try {
        indexLiveSession(dbManager, ctx.sessionManager);
      } catch (error) {
        if (!isClosedError(error)) console.warn(`⚠️ Live session indexing failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }, 50);
    liveTimer.unref?.();
  });

  // ── shutdown (registered last so it runs after flush) ──────────────
  pi.on("session_shutdown", async (_event, ctx) => {
    if (liveTimer) { clearTimeout(liveTimer); liveTimer = null; }
    const lazyUnused = config.lazyInitialization === true && config.memoryMode === "policy-only" && !initialized;
    try {
      if (lazyUnused) throw new Error(DATABASE_CLOSED_MESSAGE);
      const file = ctx?.sessionManager?.getSessionFile?.();
      if (file) indexSessionFromFile(dbManager, file);
      else if (ctx?.sessionManager) indexLiveSession(dbManager, ctx.sessionManager);
    } catch { /* best effort / lazy unused session */ }
    try {
      databaseClosed = true;
      dbManager.close();
    } catch { /* best effort */ }
  });
}

function isClosedError(error) {
  return error instanceof Error && error.message === DATABASE_CLOSED_MESSAGE;
}

export {
  loadConfig,
  MemoryStore,
  DatabaseManager,
  SkillStore,
  StandingInstructions,
  detectProject,
  detectProjectSkills,
  resolveWorkspaceRoot,
  resolveWorkspaceMemoryDir,
  resolveProjectsRoot,
  resolveSessionsDir,
  getSessionStats,
  indexAllSessionsAsync,
  retentionCutoffMs,
};
