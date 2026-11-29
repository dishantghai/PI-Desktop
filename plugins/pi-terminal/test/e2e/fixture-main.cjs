// Electron fixture: the BUILT plugin runs in this main process behind a fake `pi`,
// and its view runs in a sandboxed window whose `pluginBridge` forwards to the
// plugin's onPanelInvoke, mirroring how PI-Desktop brokers custom view channels.
// Driven by run.mjs; writes <out>/<phase>.json and screenshots.
const { app, BrowserWindow, ipcMain } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const arg = (k) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || "").split("=").slice(1).join("=");
const pluginDir = arg("plugin");
const dataDir = arg("data");
const project = arg("project");
const phase = arg("phase");
const outDir = arg("out");
const theme = arg("theme") || "dark";

app.setPath("userData", path.join(dataDir, "electron"));
app.disableHardwareAcceleration(); // deterministic offscreen-safe rendering for screenshots

globalThis.pi = {
  plugin: {
    getSettings: async () => ({ closeGraceMs: 800 }),
    getDataPath: async () => path.join(dataDir, "plugin-data"),
  },
  workspace: { get: async () => ({ path: project, name: path.basename(project) }) },
  projects: { list: async () => [] },
  events: { on() {}, off() {} },
  commands: { register: async () => {}, unregister: async () => {} },
  ui: { revealView: async () => {} },
};
const plugin = require(path.join(pluginDir, "main.js"));

ipcMain.handle("bridge", async (_e, { channel, payload }) => {
  switch (channel) {
    case "app.getAppearance":
      return { base: theme, locale: "en", theme, pluginTheme: null };
    case "workspace.get":
      return { path: project, name: path.basename(project) };
    case "session.getActive":
      return null;
    case "clipboard.writeText":
    case "shell.openExternal":
      return { ok: true };
    default:
      return plugin.onPanelInvoke(channel, payload);
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 10000, what = "condition") {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function treeOf(pid) {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8" })
    .split("\n")
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter(Boolean)
    .map((m) => ({ pid: +m[1], ppid: +m[2], comm: m[3] }));
  const out = [];
  const q = [pid];
  while (q.length) {
    const p = q.shift();
    for (const r of rows) if (r.ppid === p && !out.some((o) => o.pid === r.pid)) {
      out.push(r);
      q.push(r.pid);
    }
  }
  return out;
}

async function typeLine(win, text) {
  win.webContents.insertText(text);
  await sleep(50);
  win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Return" });
  win.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
  win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Return" });
}

async function screenText(id) {
  const snap = await plugin.onPanelInvoke("term.attach", { id });
  // strip escape sequences for assertions
  return snap.data.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
}

async function shot(win, name) {
  await sleep(400);
  const img = await win.webContents.capturePage();
  fs.writeFileSync(path.join(outDir, `${name}.png`), img.toPNG());
}

async function run() {
  await plugin.onLoad();
  const win = new BrowserWindow({
    width: 900,
    height: 520,
    show: true,
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  await win.loadFile(path.join(pluginDir, "views", "index.html"));
  const result = { phase };

  const firstTab = () =>
    win.webContents.executeJavaScript(`(() => { const t = document.querySelector('.tab'); return t && document.querySelector('.xterm') ? t.textContent : null; })()`);
  await until(firstTab, 15000, "a terminal tab in the view");
  const list = await plugin.onPanelInvoke("term.list", { projectPath: project });
  result.sessions = list.sessions;
  const id = list.sessions[0].id;
  win.focus();
  win.webContents.focus();
  await win.webContents.executeJavaScript(`document.querySelector('.xterm-helper-textarea')?.focus(), true`);

  if (phase === "first") {
    await typeLine(win, "echo E2E_$((6*7)) && cd sub && echo IN_$(basename $PWD)");
    await until(async () => /IN_sub/.test(await screenText(id)), 10000, "typed command output");
    await plugin.onPanelInvoke("term.rename", { id, title: "e2e-server" });
    await shot(win, "1-typed");

    // A view reload (or closing and reopening the panel) must not touch the shell.
    win.webContents.reload();
    await until(firstTab, 15000, "tab after reload");
    const after = await plugin.onPanelInvoke("term.list", { projectPath: project });
    result.sameAfterReload = after.sessions.length === 1 && after.sessions[0].id === id && after.sessions[0].status === "running";
    result.tabTextAfterReload = await firstTab();
    await shot(win, "2-after-view-reload");

    // Something that ignores SIGHUP, to prove quit still leaves nothing behind.
    await win.webContents.executeJavaScript(`document.querySelector('.xterm-helper-textarea')?.focus(), true`);
    await typeLine(win, "(trap '' HUP; exec sleep 300) & sleep 300");
    await until(async () => treeOf(process.pid).filter((r) => /sleep/.test(r.comm)).length >= 2, 10000, "sleeps running");
    result.treeBeforeQuit = treeOf(process.pid).filter((r) => !/Electron|Helper|chrome_crashpad/.test(r.comm)).map((r) => r.pid);
  } else {
    result.restoredText = await screenText(id);
    await shot(win, "3-restored-after-restart");
    await win.webContents.executeJavaScript(`document.querySelector('.xterm-helper-textarea')?.focus(), true`);
    await typeLine(win, "echo NOW_IN_$(basename $PWD)");
    await until(async () => /NOW_IN_sub/.test(await screenText(id)), 10000, "fresh shell in restored folder");
    result.freshShellInRestoredCwd = true;
    await shot(win, "4-restored-shell-works");
  }
  fs.writeFileSync(path.join(outDir, `${phase}.json`), JSON.stringify(result, null, 2));
}

let quitting = false;
app.on("before-quit", (e) => {
  if (quitting) return;
  e.preventDefault();
  quitting = true;
  // The host runs onUnload on quit with a 1.5s budget.
  const started = Date.now();
  Promise.race([plugin.onUnload(), sleep(1500)]).finally(() => {
    fs.writeFileSync(path.join(outDir, `${phase}-unload.json`), JSON.stringify({ unloadMs: Date.now() - started }));
    app.exit(0);
  });
});

app.whenReady().then(() =>
  run()
    .catch((err) => {
      fs.writeFileSync(path.join(outDir, `${phase}-error.txt`), String(err?.stack ?? err));
    })
    .finally(() => app.quit()),
);
