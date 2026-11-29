import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { keyAction } from "../src/view/keys.js";

const require = createRequire(import.meta.url);
const { OutputLog } = require("../src/main/output-log.js");
const { parsePs, descendants, foregroundName, childIndex } = require("../src/main/procs.js");
const { parseArgs, buildEnv } = require("../src/main/shell-env.js");

test("OutputLog returns output after a cursor and reports reset when evicted", () => {
  const log = new OutputLog(12);
  log.append("hello ");
  log.append("world");
  assert.deepEqual(log.since(0, 100), { data: "hello world", seq: 11 });
  assert.equal(log.since(11, 100), null);
  assert.deepEqual(log.since(6, 100), { data: "world", seq: 11 });
  log.append("!!!!!!!!"); // 19 > 12: evicts "hello "
  assert.deepEqual(log.since(0, 100), { reset: true, seq: 19 });
  assert.deepEqual(log.since(99, 100), { reset: true, seq: 19 });
});

test("OutputLog respects the limit and never splits a surrogate pair", () => {
  const log = new OutputLog(1000);
  log.append("ab😀cd");
  const first = log.since(0, 3); // would cut inside the emoji
  assert.equal(first.data, "ab");
  const rest = log.since(first.seq, 100);
  assert.equal(first.data + rest.data, "ab😀cd");
});

test("process tree helpers find descendants and the foreground program", () => {
  const rows = parsePs(" 10 1 /bin/zsh\n 11 10 node\n 12 11 /usr/bin/esbuild\n 13 1 other\n");
  assert.deepEqual(descendants(rows, 10).map((r) => r.pid), [11, 12]);
  assert.equal(foregroundName(rows, 10, childIndex(rows)), "esbuild");
  assert.equal(foregroundName(rows, 13, childIndex(rows)), null);
});

test("shell environment is minimal and never forwards host secrets", () => {
  const saved = { ...process.env };
  process.env.OPENAI_API_KEY = "sk-secret";
  process.env.PI_PLUGIN_ID = "local.pi-terminal";
  try {
    const env = buildEnv({ shell: "/bin/zsh", version: "0.1.0" });
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.PI_PLUGIN_ID, undefined);
    assert.equal(env.TERM, "xterm-256color");
    assert.equal(env.SHELL, "/bin/zsh");
    assert.ok(env.LANG || env.LC_ALL || env.LC_CTYPE);
  } finally {
    process.env = saved;
  }
  assert.deepEqual(parseArgs(`-l -c "echo hi there"`), ["-l", "-c", "echo hi there"]);
  assert.equal(parseArgs(""), null);
});

test("macOS key conventions", () => {
  const k = (over, ctx = {}) => keyAction({ key: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...over }, { hasSelection: false, optionIsMeta: false, ...ctx });
  assert.deepEqual(k({ key: "c", metaKey: true }, { hasSelection: true }), { kind: "copy" });
  assert.deepEqual(k({ key: "c", metaKey: true }), { kind: "none" }); // never sends ^C
  assert.equal(k({ key: "c", ctrlKey: true }), null); // ^C goes to the shell
  assert.deepEqual(k({ key: "ArrowLeft", metaKey: true }), { kind: "send", data: "\x01" });
  assert.deepEqual(k({ key: "ArrowLeft", altKey: true }), { kind: "send", data: "\x1bb" });
  assert.equal(k({ key: "ArrowLeft", altKey: true }, { optionIsMeta: true }), null);
  assert.deepEqual(k({ key: "3", metaKey: true }), { kind: "tab", index: 2 });
  assert.deepEqual(k({ key: "}", code: "BracketRight", metaKey: true, shiftKey: true }), { kind: "cycle", delta: 1 });
  assert.equal(k({ key: "a" }), null);
});

test("OutputLog trims inside a single oversized chunk", () => {
  const log = new OutputLog(5);
  log.append("0123456789");
  assert.equal(log.floor, 5);
  assert.deepEqual(log.since(1, 100), { reset: true, seq: 10 });
  assert.deepEqual(log.since(5, 100), { data: "56789", seq: 10 });
});
