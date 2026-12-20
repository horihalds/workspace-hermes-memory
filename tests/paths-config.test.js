import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadConfig } from "../src/config.js";
import { resolveDatabasePath, resolveWorkspaceMemoryDir, resolveWorkspaceRoot } from "../src/paths.js";
import { DatabaseManager } from "../src/store/db.js";

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("config loading", () => {
  it("falls back to defaults on missing/malformed config", () => {
    const dir = tmp("whm-config-");
    const missing = loadConfig(path.join(dir, "missing.json"));
    assert.equal(missing.memoryMode, "policy-only");
    assert.equal(missing.memoryCharLimit, 5000);
    fs.writeFileSync(path.join(dir, "bad.json"), "{not json");
    const bad = loadConfig(path.join(dir, "bad.json"));
    assert.equal(bad.memoryMode, "policy-only");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("merges partial config, clamps review timeout, sanitizes exclusions", () => {
    const dir = tmp("whm-config-");
    const file = path.join(dir, "config.json");
    fs.writeFileSync(file, JSON.stringify({
      memoryMode: "legacy-inject",
      memoryCharLimit: 800,
      reviewCompletionTimeoutMs: 10,
      sessionIndexExclude: ["subagent-artifacts", "../bad", "a/b", ""],
      autoConsolidate: false,
    }));
    const cfg = loadConfig(file);
    assert.equal(cfg.memoryMode, "legacy-inject");
    assert.equal(cfg.memoryCharLimit, 800);
    assert.equal(cfg.reviewCompletionTimeoutMs, 1000);
    assert.deepEqual(cfg.sessionIndexExclude, ["subagent-artifacts"]);
    assert.equal(cfg.memoryOverflowStrategy, "reject");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("normalizes memoryDir and projectsMemoryDir under agentRoot", () => {
    const dir = tmp("whm-config-");
    const agentRoot = path.join(dir, "agent");
    const file = path.join(dir, "config.json");
    fs.writeFileSync(file, JSON.stringify({
      memoryDir: "custom-memory",
      projectsMemoryDir: "projects",
    }));
    const cfg = loadConfig(file, agentRoot);
    assert.equal(cfg.memoryDir, path.join(agentRoot, "custom-memory"));
    assert.equal(cfg.projectsMemoryDir, "projects");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("workspace root database placement", () => {
  it("places memory.sqlite in the workspace memory subdir, not the Pi directory", () => {
    const dir = tmp("whm-ws-");
    const ws = path.join(dir, "repo");
    const nested = path.join(ws, "packages", "app");
    fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
    fs.mkdirSync(nested, { recursive: true });
    assert.equal(resolveWorkspaceRoot(nested), ws);
    assert.equal(resolveWorkspaceMemoryDir(nested), path.join(ws, "memory"));
    assert.equal(resolveDatabasePath(nested), path.join(ws, "memory", "memory.sqlite"));
    const db = new DatabaseManager(nested);
    assert.equal(db.getDatabasePath(), path.join(ws, "memory", "memory.sqlite"));
    db.getDb();
    assert.equal(fs.existsSync(path.join(ws, "memory", "memory.sqlite")), true);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("uses cwd as workspace root outside Git", () => {
    const dir = tmp("whm-ws-");
    assert.equal(resolveDatabasePath(dir), path.join(fs.realpathSync(dir), "memory", "memory.sqlite"));
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
