/**
 * Workspace Knowledge Base — standalone Pi extension.
 *
 * Every memory artifact (SQLite database, Markdown memory files, standing
 * instructions, and session index) lives under `<workspaceRoot>/memory/` and
 * belongs exclusively to that workspace. Nothing is shared with, read from, or
 * written for any other workspace.
 */
import * as path from "node:path";
import { loadConfig } from "./config.js";
import {
  AGENT_ROOT,
  resolveDatabasePath,
  resolveSessionsDir,
  resolveWorkspaceMemoryDir,
  resolveWorkspaceRoot,
} from "./paths.js";
import { MemoryStore } from "./store/memory-store.js";
import { DatabaseManager } from "./store/db.js";
import { StandingInstructions } from "./store/standing-instructions.js";
import { registerMemoryTool } from "./tools/memory-tool.js";
import { registerMemorySearchTool } from "./tools/memory-search-tool.js";
import { registerSessionSearchTool } from "./tools/session-search-tool.js";
import {
  setupBackgroundReview,
  setupSessionFlush,
  setupCorrectionDetector,
  registerConsolidateCommand,
  registerInsightsCommand,
  registerInterviewCommand,
  registerIndexSessionsCommand,
  registerSyncMarkdownCommand,
  registerPreviewContextCommand,
  registerStandingPinCommand,
  registerLearnMemoryCommand,
  triggerConsolidation,
} from "./handlers.js";
import { STANDING_FILE } from "./constants.js";
import { setupWorkspaceSession } from "./workspace-lifecycle.js";

export default function registerWorkspaceKnowledgeBase(pi) {
  if (!pi || typeof pi.on !== "function") return;
  const config = loadConfig();
  const sessionsDir = resolveSessionsDir(AGENT_ROOT);
  const initialDir = resolveWorkspaceMemoryDir(process.cwd());

  const store = new MemoryStore({ ...config, memoryDir: initialDir });
  const standingStore = config.standingInstructionsEnabled !== false
    ? new StandingInstructions(path.join(initialDir, STANDING_FILE))
    : null;

  const dbManager = new DatabaseManager(process.cwd(), {
    userMessageCustomTypes: config.userMessageCustomTypes,
  });
  dbManager.setQuickCheckOnOpen(config.quickCheckOnOpen ?? true);

  const runAutoConsolidation = async (target, signal) => {
    const result = await triggerConsolidation(
      pi, store, target, signal, config.consolidationTimeoutMs,
      config, null, dbManager,
    );
    if (result.deferred) {
      console.info(`Auto-consolidation for '${target}' deferred: ${result.error ?? "another session holds the consolidation lock"}`);
    } else if (config.autoConsolidationWarnOnFailure !== false && (!result.consolidated || result.partial)) {
      console.warn(`Auto-consolidation ${result.partial ? "partially " : ""}failed for '${target}': ${result.error ?? "no reason reported"}`);
    }
    return result;
  };
  store.setConsolidator((target, signal) => runAutoConsolidation(target, signal));

  const session = setupWorkspaceSession(pi, {
    config,
    store,
    standingStore,
    dbManager,
    sessionsDir,
  });

  // ── tools and commands ─────────────────────────────────────────────
  const bindWorkspaceForTool = async (cwd) => { await session.bindFromCtx({ cwd }); };
  registerMemoryTool(pi, store, dbManager, bindWorkspaceForTool);

  setupBackgroundReview(pi, store, config, { ensureMemoryReady: session.ensureReady });
  setupSessionFlush(pi, store, config, { ensureMemoryReady: session.ensureReady });
  registerConsolidateCommand(pi, store, config, dbManager);
  setupCorrectionDetector(pi, store, config, { ensureMemoryReady: session.ensureReady });
  registerInsightsCommand(pi, store, dbManager);
  registerInterviewCommand(pi, store);
  registerLearnMemoryCommand(pi);
  registerSyncMarkdownCommand(pi, dbManager, (cwd) => resolveWorkspaceMemoryDir(cwd ?? process.cwd()));
  registerPreviewContextCommand(pi, store, config, standingStore);
  if (standingStore) registerStandingPinCommand(pi, standingStore);
  registerSessionSearchTool(pi, dbManager, config.sessionSearch ?? { variant: "legacy" }, {
    sessionsDir,
    bindWorkspace: bindWorkspaceForTool,
  });
  registerMemorySearchTool(pi, dbManager, {
    usageTrackingEnabled: config.usageHitTrackingEnabled,
    bindWorkspace: bindWorkspaceForTool,
  });
  registerIndexSessionsCommand(pi, config, dbManager, sessionsDir);
}

export {
  loadConfig,
  MemoryStore,
  DatabaseManager,
  resolveDatabasePath,
  resolveWorkspaceMemoryDir,
  resolveWorkspaceRoot,
};
