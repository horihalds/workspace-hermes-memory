import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DATABASE_DIR, DATABASE_FILENAME, DEFAULT_PROJECTS_MEMORY_DIR } from "./constants.js";

export function expandHome(input) {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

export function resolveAgentRoot(env = process.env) {
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  return configured ? path.resolve(expandHome(configured)) : path.join(os.homedir(), ".pi", "agent");
}

export const AGENT_ROOT = resolveAgentRoot();

/**
 * Resolve the workspace root for a working directory.
 *
 * The workspace root is the nearest ancestor carrying a `.git` entry (file or
 * directory, so linked worktrees stay at their own checkout), or the directory
 * itself when outside Git. The SQLite database always lives directly in this
 * root — never in the Pi agent directory. The database file itself lives in
 * the `<workspaceRoot>/memory/` subdirectory.
 */
export function resolveWorkspaceRoot(cwd = process.cwd()) {
  let current = path.resolve(cwd || process.cwd());
  try {
    if (!fs.statSync(current).isDirectory()) current = path.dirname(current);
  } catch {
    // Non-existent cwd: use the resolved path as-is.
  }

  let probe = current;
  for (;;) {
    try {
      fs.lstatSync(path.join(probe, ".git"));
      return probe;
    } catch {
      // keep walking
    }
    const parent = path.dirname(probe);
    if (parent === probe) return current;
    probe = parent;
  }
}

/**
 * Workspace database path: `<workspaceRoot>/memory/memory.sqlite`.
 */
export function resolveDatabasePath(cwd = process.cwd(), filename = DATABASE_FILENAME) {
  return path.join(resolveWorkspaceRoot(cwd), DATABASE_DIR, filename);
}

export function normalizeConfiguredMemoryDir(input, agentRoot = AGENT_ROOT) {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  const expanded = expandHome(trimmed);
  if (path.isAbsolute(expanded)) return path.normalize(expanded);
  return path.resolve(agentRoot, expanded);
}

function isSafeRelativeDirectory(input) {
  const segments = input.split(/[\\/]+/).filter(Boolean);
  return segments.length === 1 && segments[0] !== "." && segments[0] !== "..";
}

export function normalizeProjectsMemoryDir(input, agentRoot = AGENT_ROOT) {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  const expanded = expandHome(trimmed);
  let relative = expanded;

  if (path.isAbsolute(expanded)) {
    const resolved = path.resolve(expanded);
    const relativeToAgentRoot = path.relative(agentRoot, resolved);
    if (
      relativeToAgentRoot === ""
      || relativeToAgentRoot.startsWith("..")
      || path.isAbsolute(relativeToAgentRoot)
    ) {
      return undefined;
    }
    relative = relativeToAgentRoot;
  }

  const normalized = path.normalize(relative).replace(/^[\\/]+|[\\/]+$/g, "");
  if (!isSafeRelativeDirectory(normalized)) return undefined;
  return normalized;
}

export function resolveProjectsRoot(projectsMemoryDir = DEFAULT_PROJECTS_MEMORY_DIR, agentRoot = AGENT_ROOT) {
  const normalized = normalizeProjectsMemoryDir(projectsMemoryDir, agentRoot) ?? DEFAULT_PROJECTS_MEMORY_DIR;
  return path.join(agentRoot, normalized);
}

export function resolveGlobalMemoryDir(config, agentRoot = AGENT_ROOT) {
  const legacy = path.join(agentRoot, "memory");
  const configured = config.memoryDir?.trim();
  const pointsToLegacy = configured ? path.resolve(configured) === path.resolve(legacy) : false;
  if (!configured || pointsToLegacy) return path.join(agentRoot, "pi-hermes-memory");
  return configured;
}

export function resolveSessionsDir(agentRoot = AGENT_ROOT) {
  return process.env.PI_CODING_AGENT_SESSION_DIR || path.join(agentRoot, "sessions");
}
