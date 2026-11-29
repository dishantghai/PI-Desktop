// Loads the BUILT plugin (out/local.pi-terminal/main.js) the way the host does:
// a global `pi`, then onLoad / onPanelInvoke / onUnload. Run `node build.mjs` first
// (`npm test` does).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "..", "out", "local.pi-terminal", "main.js");
const require = createRequire(import.meta.url);

let root;
let project;
let other;
let plugin;
const events = new Map();

before(async () => {
  assert.ok(existsSync(entry), "run `node build.mjs` before the plugin test");
  root = realpathSync(mkdtempSync(join(tmpdir(), "pi-term-plugin-")));
  project = join(root, "project");
  other = join(root, "not-a-project");
  mkdirSync(project);
  mkdirSync(other);
  globalThis.pi = {
    plugin: {
      getSettings: async () => ({ shellArgs: "-f", closeGraceMs: 500 }),
      getDataPath: async () => join(root, "data"),
    },
    workspace: { get: async () => ({ path: project, name: "project" }) },
    projects: { list: async () => [] },
    events: {
      on: (name, fn) => events.set(name, fn),
      off: (name) => events.delete(name),
    },
    commands: { register: async () => {}, unregister: async () => {} },
    ui: { revealView: async () => {} },
  };
  plugin = require(entry);
  await plugin.onLoad();
});

after(async () => {
  await plugin?.onUnload();
  delete globalThis.pi;
  rmSync(root, { recursive: true, force: true });
});

test("a view can open a terminal in the open project and read its output", async () => {
  const meta = await plugin.onPanelInvoke("term.create", { projectPath: project, cols: 80, rows: 24 });
  assert.equal(meta.cwd, project);
  await plugin.onPanelInvoke("term.input", { id: meta.id, data: "echo PLUGIN_$((6*7))\r" });
  let out = "";
  let seq = 0;
  let rev = 0;
  for (let i = 0; i < 40 && !/PLUGIN_42/.test(out); i++) {
    const r = await plugin.onPanelInvoke("term.poll", { projectPath: project, clientId: "t", cursors: { [meta.id]: seq }, rev, timeoutMs: 300 });
    rev = r.rev;
    const u = r.updates[meta.id];
    if (u?.data) {
      out += u.data;
      seq = u.seq;
    }
  }
  assert.match(out, /PLUGIN_42/);
  const list = await plugin.onPanelInvoke("term.list", { projectPath: project });
  assert.equal(list.sessions.length, 1);
});

test("a view cannot start shells outside known projects", async () => {
  await assert.rejects(plugin.onPanelInvoke("term.create", { projectPath: other }), /not an open project/);
  await assert.rejects(plugin.onPanelInvoke("term.create", { projectPath: "relative/path" }), /absolute/);
  await assert.rejects(plugin.onPanelInvoke("term.input", { id: 42, data: "x" }), /id must be a string/);
  await assert.rejects(plugin.onPanelInvoke("term.nope", {}), /unknown channel/);
});

test("unload saves state and leaves no shell running", async () => {
  const { sessions } = await plugin.onPanelInvoke("term.list", { projectPath: project });
  const procs = require("../src/main/procs.js");
  const rows = await procs.snapshot();
  // find the shell(s) we started: children of this test process running zsh
  const shells = rows.filter((r) => r.ppid === process.pid && /zsh/.test(r.comm)).map((r) => r.pid);
  assert.ok(shells.length >= 1);
  await plugin.onUnload();
  plugin = null;
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(shells.filter(procs.isAlive), []);
  const saved = JSON.parse(readFileSync(join(root, "data", "terminals", "terminals.json"), "utf8"));
  assert.deepEqual(saved.sessions.map((s) => s.id), sessions.map((s) => s.id));
});
