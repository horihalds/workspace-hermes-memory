import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

function createMockPi() {
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const pi = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(name, command) { commands.set(name, command); },
    sendUserMessage() {},
  };
  const emit = async (event, payload, ctx) => {
    for (const fn of handlers.get(event) ?? []) await fn(payload, ctx);
  };
  return { pi, handlers, tools, commands, emit };
}

describe("extension lifecycle", () => {

  it("exposes only the documented public API from src/index.js", async () => {
    const mod = await import(`../src/index.js?exports=${Date.now()}`);
    assert.deepEqual(Object.keys(mod).sort(), [
      "DatabaseManager",
      "MemoryStore",
      "default",
      "loadConfig",
      "resolveDatabasePath",
      "resolveWorkspaceMemoryDir",
      "resolveWorkspaceRoot",
    ]);
  });

  it("registers tools/commands and stores the database in the workspace memory subdir", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "whm-ext-"));
    const ws = path.join(dir, "workspace");
    const agent = path.join(dir, "agent");
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(agent, { recursive: true });
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agent;
    const { default: register, DatabaseManager, MemoryStore } = await import(`../src/index.js?t=${Date.now()}`);
    const { pi, tools, commands, emit } = createMockPi();
    register(pi);

    const notifications = [];
    const ctx = {
      cwd: ws,
      isProjectTrusted: () => true,
      sessionManager: {
        getBranch: () => [],
        getHeader: () => null,
        getEntries: () => [],
        getSessionFile: () => undefined,
      },
      ui: { notify: (message, level) => notifications.push({ message, level }) },
      modelRegistry: { getAll: () => [] },
    };
    await emit("session_start", {}, ctx);
    for (const name of ["memory_add", "memory_replace", "memory_remove", "memory_search", "session_search"]) {
      assert.ok(tools.has(name), `missing tool ${name}`);
    }
    assert.equal(tools.has("skill_manage"), false, "skills should be stripped out");
    for (const name of ["memory-insights", "memory-consolidate", "memory-pin", "memory-index-sessions", "memory-sync-markdown"]) {
      assert.ok(commands.has(name), `missing command ${name}`);
    }
    assert.equal(commands.has("memory-skills"), false, "skills command should be stripped out");
    assert.equal(commands.has("memory-switch-project"), false, "cross-project command should be stripped out");

    const added = await tools.get("memory_add").execute("id1", { target: "memory", content: "workspace root database rule" }, undefined, undefined, ctx);
    assert.match(added.content[0].text, /"success":true/);
    assert.equal(fs.existsSync(path.join(ws, "memory", "memory.sqlite")), true);
    assert.equal(fs.existsSync(path.join(ws, "memory", "MEMORY.md")), true);
    assert.equal(fs.existsSync(path.join(ws, "memory", "skills")), false);
    assert.equal(fs.existsSync(path.join(ws, "memory", "projects-memory")), false);
    assert.equal(fs.existsSync(path.join(agent, "sessions.db")), false);
    assert.deepEqual(fs.readdirSync(agent), [], "extension must not write memory files under the Pi agent root");

    const search = await tools.get("memory_search").execute("id2", { query: "database rule" }, undefined, undefined, ctx);
    assert.match(search.content[0].text, /workspace root database rule/);

    await commands.get("memory-pin").handler("never run find /", ctx);
    // The handler mutates appendSystemPrompt on the normalized options clone.
    const options = { sections: [] };
    await emit("before_agent_start", { systemPrompt: "BASE", systemPromptOptions: options }, ctx);
    assert.match(options.appendSystemPrompt, /memory-policy/);
    assert.match(options.appendSystemPrompt, /standing-instructions/);

    await emit("session_shutdown", { reason: "exit" }, ctx);
    assert.equal(fs.existsSync(path.join(ws, "memory", "memory.sqlite")), true);
    assert.equal(fs.existsSync(path.join(ws, "memory", "STANDING.md")), true);
    assert.equal(fs.existsSync(path.join(ws, "memory", "USER.md")), false);
    assert.deepEqual(fs.readdirSync(agent), [], "extension must not write memory files under the Pi agent root");
    assert.ok(notifications.length > 0);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
