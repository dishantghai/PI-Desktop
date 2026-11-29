#!/usr/bin/env node
// E2E: real xterm view in Electron + built plugin + real shells.
//   phase 1: open view -> terminal appears in the project; type; view reload keeps the shell;
//            start processes (one ignores SIGHUP); quit the app.
//   check:   every process from phase 1 is gone after quit, within the unload budget.
//   phase 2: relaunch -> same tab, name, folder and scrollback restored; a fresh shell works there.
// Usage: PI_DESKTOP_ELECTRON_BIN=/path/to/Electron node test/e2e/run.mjs [outDir]
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = join(here, "../../out/local.pi-terminal");
const electron = process.env.PI_DESKTOP_ELECTRON_BIN;
assert.ok(electron && existsSync(electron), "set PI_DESKTOP_ELECTRON_BIN to an Electron binary");
assert.ok(existsSync(join(pluginDir, "main.js")), "run `node build.mjs` first");

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pi-term-e2e-")));
const project = join(scratch, "project");
mkdirSync(join(project, "sub"), { recursive: true });
const dataDir = join(scratch, "data");
const outDir = process.argv[2] ?? join(scratch, "out");
mkdirSync(outDir, { recursive: true });

function launch(phase) {
  const r = spawnSync(
    electron,
    [join(here, "fixture-main.cjs"), `--plugin=${pluginDir}`, `--data=${dataDir}`, `--project=${project}`, `--phase=${phase}`, `--out=${outDir}`],
    { encoding: "utf8", timeout: 90_000, env: { ...process.env, ELECTRON_ENABLE_LOGGING: "0" } },
  );
  const errFile = join(outDir, `${phase}-error.txt`);
  if (existsSync(errFile)) throw new Error(`${phase} failed:\n${readFileSync(errFile, "utf8")}\n${r.stderr?.slice(-2000) ?? ""}`);
  assert.ok(existsSync(join(outDir, `${phase}.json`)), `${phase} produced no result; stderr:\n${r.stderr?.slice(-2000)}`);
  return JSON.parse(readFileSync(join(outDir, `${phase}.json`), "utf8"));
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

try {
  const first = launch("first");
  assert.equal(first.sessions.length, 1, "one terminal opened automatically");
  assert.equal(first.sessions[0].cwd, project, "terminal starts in the project");
  assert.equal(first.sameAfterReload, true, "view reload keeps the same running shell");
  assert.match(first.tabTextAfterReload, /e2e-server/);
  assert.ok(first.treeBeforeQuit.length >= 3, `shell + 2 sleeps expected, got ${first.treeBeforeQuit}`);
  const unload1 = JSON.parse(readFileSync(join(outDir, "first-unload.json"), "utf8"));
  assert.ok(unload1.unloadMs < 1500, `unload took ${unload1.unloadMs}ms (> app-quit budget)`);
  const survivors = first.treeBeforeQuit.filter(alive);
  assert.deepEqual(survivors, [], "no shell or child survives the app quit");
  console.log(`✔ phase 1: opened in project, survived view reload, quit in ${unload1.unloadMs}ms with no orphans`);

  const second = launch("second");
  assert.equal(second.sessions.length, 1);
  assert.equal(second.sessions[0].id, first.sessions[0].id, "same tab restored");
  assert.equal(second.sessions[0].customTitle, "e2e-server", "tab name restored");
  assert.equal(second.sessions[0].cwd, join(project, "sub"), "working folder restored");
  assert.match(second.restoredText, /E2E_42/, "scrollback restored");
  assert.match(second.restoredText, /restored from/, "restore divider shown");
  assert.equal(second.freshShellInRestoredCwd, true);
  console.log("✔ phase 2: tab, name, folder and scrollback restored; fresh shell runs in the restored folder");
  console.log(`screenshots: ${outDir}`);
} finally {
  if (!process.argv[2]) rmSync(scratch, { recursive: true, force: true });
  else rmSync(join(scratch, "data"), { recursive: true, force: true });
}
