// Integration tests with real shells in real pseudo-terminals (no Electron needed:
// node-pty is N-API, so the same binary runs here and in the plugin process).
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const pty = require("node-pty"); // same package the build vendors
const { TerminalManager } = require("../src/main/manager.js");
const { Store } = require("../src/main/store.js");
const { buildEnv } = require("../src/main/shell-env.js");
const procs = require("../src/main/procs.js");

let root;
let project;
before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pi-term-test-")));
  project = join(root, "project");
  mkdirSync(join(project, "sub"), { recursive: true });
});
after(() => rmSync(root, { recursive: true, force: true }));

const settings = {
  restore: "full",
  closeOnExit: "never",
  scrollback: 1000,
  persistLines: 500,
  closeGraceMs: 600,
  liveBufferChars: 200_000,
};

const live = new Set();
afterEach(async () => {
  for (const m of live) await m.shutdown(500).catch(() => {});
  live.clear();
});

function makeManager(dataDir, overrides = {}) {
  const s = { ...settings, ...overrides };
  const m = new TerminalManager({
    pty,
    store: new Store(dataDir),
    settings: () => s,
    // -f: no user rc files, so the test does not depend on this machine's dotfiles.
    spawnSpec: () => ({ file: "/bin/zsh", args: ["-f"], env: { ...buildEnv({ shell: "/bin/zsh", version: "test" }), PS1: "$ " } }),
  });
  live.add(m);
  return m;
}

/** Poll until the accumulated output of `id` matches `re`. */
async function readUntil(m, id, re, cursor = 0, ms = 8000) {
  let out = "";
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const r = await m.poll({ projectKey: project, cursors: { [id]: cursor }, rev: m.rev, timeoutMs: 500 });
    const u = r.updates[id];
    if (u?.reset) {
      // Fell behind the live buffer: a view re-attaches from a snapshot.
      const snap = await m.attach(id);
      out += snap.data;
      cursor = snap.seq;
    } else if (u?.data) {
      out += u.data;
      cursor = u.seq;
    }
    if (re.test(out)) return { out, cursor };
  }
  throw new Error(`timed out waiting for ${re}; got: ${JSON.stringify(out.slice(-400))}`);
}

test("opens in the project, streams output, and long-poll wakes on new data", async () => {
  const m = makeManager(join(root, "d1"));
  m.start();
  const meta = m.create({ projectKey: project, cols: 80, rows: 24 });
  assert.equal(meta.cwd, project);
  m.input(meta.id, "pwd\r");
  const { out } = await readUntil(m, meta.id, new RegExp(project.replace(/[/.]/g, "\\$&")));
  assert.match(out, /project/);
  assert.equal(m.list(project).sessions.length, 1);
  await m.shutdown(1000);
});

test("survives a restart: tabs, cwd, title and scrollback come back", async () => {
  const data = join(root, "d2");
  const m1 = makeManager(data);
  m1.start();
  const meta = m1.create({ projectKey: project, cols: 80, rows: 24 });
  m1.rename(meta.id, "server");
  m1.input(meta.id, "cd sub && echo MARKER_$((40+2))\r");
  await readUntil(m1, meta.id, /MARKER_42/);
  await m1.shutdown(1500); // persists before hanging up

  const m2 = makeManager(data);
  assert.equal(m2.restore(), 1);
  m2.start();
  const [restored] = m2.list(project).sessions;
  assert.equal(restored.id, meta.id);
  assert.equal(restored.customTitle, "server");
  assert.equal(restored.status, "dormant");
  assert.equal(restored.cwd, join(project, "sub"));
  const snap = await m2.attach(meta.id, { cols: 80, rows: 24 });
  assert.match(snap.data, /MARKER_42/);
  assert.match(snap.data, /restored from/);
  m2.input(meta.id, "pwd\r");
  await readUntil(m2, meta.id, /project\/sub/, snap.seq);
  await m2.shutdown(1000);
});

test("restore: off keeps nothing on disk", async () => {
  const data = join(root, "d3");
  const m1 = makeManager(data, { restore: "off" });
  m1.start();
  m1.create({ projectKey: project, cols: 80, rows: 24 });
  await m1.shutdown(1000);
  const m2 = makeManager(data, { restore: "off" });
  assert.equal(m2.restore(), 0);
});

test("closing a busy terminal asks first, then leaves no process behind — even ones that ignore SIGHUP", async () => {
  const m = makeManager(join(root, "d4"));
  m.start();
  const meta = m.create({ projectKey: project, cols: 80, rows: 24 });
  // A background job that ignores hangup, plus a foreground sleep.
  m.input(meta.id, "(trap '' HUP; exec sleep 300) & echo BG_READY\r");
  await readUntil(m, meta.id, /BG_READY/);
  m.input(meta.id, "sleep 300\r");
  const shellPid = m.get(meta.id).pty.pid;
  let tree = [];
  for (let i = 0; i < 100 && tree.length < 3; i++) {
    await new Promise((r) => setTimeout(r, 50));
    tree = [shellPid, ...procs.descendants(await procs.snapshot(), shellPid).map((r) => r.pid)];
  }
  assert.ok(tree.length >= 3, `expected shell + 2 sleeps, got ${tree}`);

  const first = await m.close(meta.id, false);
  assert.equal(first.closed, false);
  assert.equal(first.needsConfirm, true);
  assert.ok(first.processes.includes("sleep"));

  const second = await m.close(meta.id, true);
  assert.equal(second.closed, true);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(tree.filter(procs.isAlive), [], "every process in the tree is gone");
  assert.equal(m.list(project).sessions.length, 0);
  await m.shutdown(500);
});

test("shutdown ends every shell tree within its budget", async () => {
  const m = makeManager(join(root, "d5"));
  m.start();
  const a = m.create({ projectKey: project, cols: 80, rows: 24 });
  const b = m.create({ projectKey: project, cols: 80, rows: 24 });
  m.input(a.id, "(trap '' HUP; exec sleep 300) &\r");
  m.input(b.id, "sleep 300\r");
  await new Promise((r) => setTimeout(r, 500));
  const rows = await procs.snapshot();
  const pids = [a, b].flatMap(({ id }) => {
    const pid = m.get(id).pty.pid;
    return [pid, ...procs.descendants(rows, pid).map((r) => r.pid)];
  });
  const started = Date.now();
  await m.shutdown(1200);
  assert.ok(Date.now() - started < 1500, "stays inside the app-quit unload budget");
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(pids.filter(procs.isAlive), []);
});

test("exit shows a restart hint; Enter restarts in the same folder", async () => {
  const m = makeManager(join(root, "d6"));
  m.start();
  const meta = m.create({ projectKey: project, cols: 80, rows: 24 });
  m.input(meta.id, "exit 3\r");
  const { cursor } = await readUntil(m, meta.id, /exited with code 3/);
  assert.equal(m.get(meta.id).status, "exited");
  m.input(meta.id, "\r");
  m.input(meta.id, "echo AGAIN\r");
  await readUntil(m, meta.id, /AGAIN/, cursor);
  assert.equal(m.get(meta.id).status, "running");
  await m.shutdown(800);
});

test("clean exit closes the tab when closeOnExit is 'clean'", async () => {
  const m = makeManager(join(root, "d7"), { closeOnExit: "clean" });
  m.start();
  const meta = m.create({ projectKey: project, cols: 80, rows: 24 });
  m.input(meta.id, "exit\r");
  const deadline = Date.now() + 5000;
  while (m.sessions.has(meta.id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.equal(m.sessions.has(meta.id), false);
  await m.shutdown(500);
});

test("a late view gets a reset and re-attaches when it fell behind the live buffer", async () => {
  const m = makeManager(join(root, "d8"), { liveBufferChars: 2000 });
  m.start();
  const meta = m.create({ projectKey: project, cols: 80, rows: 24 });
  m.input(meta.id, "for i in {1..300}; do echo line-$i; done; echo DONE\r");
  await readUntil(m, meta.id, /^DONE\r?$/m);
  const r = await m.poll({ projectKey: project, cursors: { [meta.id]: 1 }, rev: m.rev, timeoutMs: 100 });
  assert.equal(r.updates[meta.id].reset, true);
  const snap = await m.attach(meta.id);
  assert.match(snap.data, /line-300/);
  await m.shutdown(500);
});
