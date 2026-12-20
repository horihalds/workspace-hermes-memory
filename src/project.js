/**
 * Project detection — project-scoped memory lives under
 * `<workspaceRoot>/memory/<projectsMemoryDir>/<projectName>/`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { resolveProjectsRoot, resolveWorkspaceMemoryDir } from "./paths.js";

function findGitRepoRoot(dir) {
  let current = path.resolve(dir);
  for (;;) {
    const dotGit = path.join(current, ".git");
    let stat;
    try { stat = fs.statSync(dotGit); } catch { stat = undefined; }
    if (stat?.isDirectory()) return current;
    if (stat?.isFile()) {
      try {
        const pointer = fs.readFileSync(dotGit, "utf-8");
        const match = /^gitdir:\s*(.+)$/m.exec(pointer);
        if (match) {
          const gitDir = path.resolve(current, match[1].trim());
          try {
            const commonDir = fs.readFileSync(path.join(gitDir, "commondir"), "utf-8").trim();
            if (commonDir) {
              const resolved = path.resolve(gitDir, commonDir);
              return path.basename(resolved) === ".git" ? path.dirname(resolved) : resolved;
            }
          } catch { /* ignore */ }
          const parent = path.dirname(gitDir);
          return path.basename(parent) === "worktrees" ? path.dirname(parent) : current;
        }
      } catch { /* ignore */ }
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function findWorktreeTop(dir) {
  let current = path.resolve(dir);
  for (;;) {
    try {
      fs.lstatSync(path.join(current, ".git"));
      return current;
    } catch { /* keep walking */ }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function detectProject(projectsMemoryDir = "projects-memory", cwd, agentRoot) {
  const dir = cwd ?? process.cwd();
  const resolved = path.resolve(dir);
  const resolvedHome = path.resolve(os.homedir());
  if (!resolved || resolved === "/" || resolved === resolvedHome) return { name: null, memoryDir: null };
  const cwdName = path.basename(resolved);
  if (!cwdName || cwdName === "." || cwdName === "..") return { name: null, memoryDir: null };

  const storageRoot = agentRoot ?? resolveWorkspaceMemoryDir(resolved);
  const projectsRoot = resolveProjectsRoot(projectsMemoryDir, storageRoot);
  let name = cwdName;
  const repoRoot = findGitRepoRoot(resolved);
  if (repoRoot && repoRoot !== resolved && repoRoot !== resolvedHome) {
    const repoName = path.basename(repoRoot);
    if (repoName && repoName !== cwdName) {
      if (!fs.existsSync(path.join(projectsRoot, repoName)) && fs.existsSync(path.join(projectsRoot, cwdName))) {
        name = cwdName;
      } else {
        name = repoName;
      }
    }
  }
  return { name, memoryDir: path.join(projectsRoot, name) };
}

export function detectProjectSkills(projectsMemoryDir = "projects-memory", cwd, agentRoot) {
  const project = detectProject(projectsMemoryDir, cwd, agentRoot);
  let repoSkillsDir = null;
  let worktreeTop = null;
  if (project.name) {
    const found = findWorktreeTop(cwd ?? process.cwd());
    if (found && found !== path.resolve(os.homedir())) {
      worktreeTop = found;
      repoSkillsDir = path.join(found, ".agents", "skills");
    }
  }
  return {
    ...project,
    skillsDir: project.memoryDir ? path.join(project.memoryDir, "skills") : null,
    repoSkillsDir,
    worktreeTop,
  };
}
