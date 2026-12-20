/**
 * Workspace binding, lazy initialization, and Pi session lifecycle events.
 *
 * Keeps the extension entrypoint focused on wiring while isolating the
 * mutable workspace path, database initialization, and session hooks here.
 */
import * as path from "node:path";
import { buildPromptContext } from "./prompt-context.js";
import {
  migrateLegacyDatabase,
  migrateThenSyncMarkdownMemories,
} from "./maintenance.js";
import {
  pruneOldSessions,
  pruneSessionsOutsideWorkspace,
  indexLiveSession,
  indexSessionFromFile,
  indexAllSessionsAsync,
  retentionCutoffMs,
} from "./store/session-indexer.js";
import { resolveWorkspaceMemoryDir, resolveWorkspaceRoot } from "./paths.js";
import { STANDING_FILE, DATABASE_CLOSED_MESSAGE } from "./constants.js";

function isClosedError(error) {
  return error instanceof Error && error.message === DATABASE_CLOSED_MESSAGE;
}

export function setupWorkspaceSession(pi, {
  config,
  store,
  standingStore,
  dbManager,
  sessionsDir,
  initialCwd = process.cwd(),
}) {
  let workspaceRoot = resolveWorkspaceRoot(initialCwd);
  let globalDir = resolveWorkspaceMemoryDir(initialCwd);
  let initialized = false;
  let initializing = null;
  let databaseClosed = false;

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
    initialized = false;
    return true;
  };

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
      try {
        await migrateThenSyncMarkdownMemories(dbManager, null, globalDir);
      } catch (error) {
        console.warn(`⚠️ Markdown memory sync failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      await store.loadFromDisk();
      try {
        pruneSessionsOutsideWorkspace(dbManager, workspaceRoot);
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
          dbManager, sessionsDir,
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
    }
  };

  // ── session lifecycle ──────────────────────────────────────────────
  pi.on("session_start", async (_event, ctx) => {
    if (ctx?.cwd) bindWorkspacePaths(ctx.cwd);
    const lazy = config.lazyInitialization === true && config.memoryMode === "policy-only";
    if (standingStore) await standingStore.load();
    if (!lazy) await ensureReady(ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (ctx?.cwd) {
      const changed = bindWorkspacePaths(ctx.cwd);
      if (changed) {
        dbManager.setWorkspace(ctx.cwd);
        initialized = false;
      }
    }
    if (ctx?.cwd && !initialized && config.memoryMode !== "policy-only") await ensureReady(ctx);
    if (standingStore && !standingStore.isLoaded()) await standingStore.load();
    const promptContext = await buildPromptContext(config, store, standingStore, workspaceRoot);
    if (!promptContext) return;
    const promptOptions = event?.systemPromptOptions;
    if (promptOptions && "sections" in promptOptions) {
      promptOptions.appendSystemPrompt = [promptOptions.appendSystemPrompt, promptContext].filter(Boolean).join("\n\n");
      return;
    }
    return { systemPrompt: `${event?.systemPrompt ?? ""}\n\n${promptContext}` };
  });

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

  return { bindWorkspacePaths, ensureInitialized, ensureReady, bindFromCtx };
}
