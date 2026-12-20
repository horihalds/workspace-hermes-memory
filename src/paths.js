import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DATABASE_DIR, DATABASE_FILENAME } from "./constants.js";

function expandHome(input) {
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
 * itself when outside Git. All memory artifacts live directly under this root
 * in the `memory/` subdirectory — never in the Pi agent directory and never
 * shared with any other workspace.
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
 * Workspace memory directory: `<workspaceRoot>/memory`.
 */
export function resolveWorkspaceMemoryDir(cwd = process.cwd()) {
  return path.join(resolveWorkspaceRoot(cwd), DATABASE_DIR);
}

/**
 * Workspace database path: `<workspaceRoot>/memory/memory.sqlite`.
 */
export function resolveDatabasePath(cwd = process.cwd(), filename = DATABASE_FILENAME) {
  return path.join(resolveWorkspaceMemoryDir(cwd), filename);
}

export function resolveSessionsDir(agentRoot = AGENT_ROOT) {
  return process.env.PI_CODING_AGENT_SESSION_DIR || path.join(agentRoot, "sessions");
}

export function isPathInside(child, parent) {
  if (!child || !parent) return false;
  const resolvedChild = path.resolve(child);
  const resolvedParent = path.resolve(parent);
  const relative = path.relative(resolvedParent, resolvedChild);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
