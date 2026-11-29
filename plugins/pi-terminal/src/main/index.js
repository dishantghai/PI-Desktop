"use strict";

/* global pi */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { TerminalManager, TerminalError } = require("./manager");
const { Store } = require("./store");
const { resolveShell, shellArgs, buildEnv } = require("./shell-env");

const VERSION = "0.1.0";
const VIEW_ID = "terminal";

const DEFAULTS = {
  shell: "",
  shellArgs: "",
  restore: "full", // full | layout | off
  closeOnExit: "clean", // clean | always | never
  scrollback: 5000,
  persistLines: 2000,
  closeGraceMs: 1500,
  liveBufferChars: 2_000_000,
  fontSize: 13,
  fontFamily: "",
  cursorStyle: "block",
  cursorBlink: true,
  macOptionIsMeta: false,
  copyOnSelect: false,
};

let settings = { ...DEFAULTS };
/** @type {TerminalManager | null} */
let manager = null;
let exitGuard = null;
let projectCache = { at: 0, roots: new Set() };

function normalizeSettings(raw) {
  const s = { ...DEFAULTS, ...(raw && typeof raw === "object" ? raw : {}) };
  const int = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : d);
  s.scrollback = int(s.scrollback, 100, 100_000, DEFAULTS.scrollback);
  s.persistLines = int(s.persistLines, 0, s.scrollback, Math.min(DEFAULTS.persistLines, s.scrollback));
  s.closeGraceMs = int(s.closeGraceMs, 100, 10_000, DEFAULTS.closeGraceMs);
  s.liveBufferChars = DEFAULTS.liveBufferChars;
  s.fontSize = int(s.fontSize, 8, 32, DEFAULTS.fontSize);
  if (!["full", "layout", "off"].includes(s.restore)) s.restore = DEFAULTS.restore;
  if (!["clean", "always", "never"].includes(s.closeOnExit)) s.closeOnExit = DEFAULTS.closeOnExit;
  if (!["block", "bar", "underline"].includes(s.cursorStyle)) s.cursorStyle = DEFAULTS.cursorStyle;
  for (const key of ["cursorBlink", "macOptionIsMeta", "copyOnSelect"]) s[key] = Boolean(s[key]);
  return s;
}

function loadPty() {
  const dir = path.join(__dirname, "vendor", "node-pty");
  // Package extraction can drop the executable bit node-pty's helper needs on macOS.
  const helper = path.join(dir, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper");
  try {
    const mode = fs.statSync(helper).mode;
    if ((mode & 0o111) === 0) fs.chmodSync(helper, 0o755);
  } catch {
    // not present on this platform
  }
  return require(dir);
}

function spawnSpec() {
  const file = resolveShell(settings.shell);
  return { file, args: shellArgs(file, settings.shellArgs), env: buildEnv({ shell: file, version: VERSION }) };
}

// ---- project resolution ---------------------------------------------------

function canonical(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

async function knownRoots() {
  if (Date.now() - projectCache.at < 10_000) return projectCache.roots;
  const roots = new Set();
  try {
    const ws = await pi.workspace.get();
    if (ws?.path && !ws.remote) roots.add(canonical(ws.path));
  } catch {
    // no workspace
  }
  try {
    for (const p of await pi.projects.list()) {
      for (const r of [p.primaryPath, ...(p.roots ?? [])]) if (typeof r === "string") roots.add(canonical(r));
    }
  } catch {
    // host unavailable
  }
  roots.delete(null);
  projectCache = { at: Date.now(), roots };
  return roots;
}

/**
 * The view says which project it is showing; the plugin only accepts a
 * directory the host knows as a project (or the home directory when no project
 * is open), so a view cannot start shells in arbitrary places.
 */
async function resolveProject(projectPath) {
  const home = canonical(os.homedir()) ?? os.homedir();
  if (projectPath === null || projectPath === undefined || projectPath === "") return home;
  if (typeof projectPath !== "string" || !path.isAbsolute(projectPath)) throw new TerminalError("INVALID", "projectPath must be absolute");
  const key = canonical(projectPath);
  if (!key) throw new TerminalError("INVALID", "project directory does not exist");
  if (key === home) return home;
  let roots = await knownRoots();
  if (!roots.has(key)) {
    projectCache.at = 0; // the project may have been opened a moment ago
    roots = await knownRoots();
  }
  if (!roots.has(key)) throw new TerminalError("INVALID", "not an open project");
  return key;
}

// ---- panel channel validation ---------------------------------------------

function str(v, max, name) {
  if (typeof v !== "string" || v.length > max) throw new TerminalError("INVALID", `${name} must be a string ≤ ${max} chars`);
  return v;
}

function size(p) {
  const cols = Number(p?.cols);
  const rows = Number(p?.rows);
  return Number.isFinite(cols) && Number.isFinite(rows) ? { cols, rows } : undefined;
}

function cursors(v) {
  const out = {};
  if (!v || typeof v !== "object") return out;
  for (const [id, seq] of Object.entries(v).slice(0, 64)) if (typeof id === "string" && Number.isInteger(seq)) out[id] = seq;
  return out;
}

async function onPanelInvoke(channel, payload) {
  if (!manager) throw new TerminalError("CLOSED", "terminal service is not running");
  const p = payload && typeof payload === "object" ? payload : {};
  try {
    switch (channel) {
      case "term.config":
        return { settings, shell: path.basename(resolveShell(settings.shell)), home: os.homedir() };
      case "term.list":
        return { projectKey: await resolveProject(p.projectPath), ...manager.list(await resolveProject(p.projectPath)) };
      case "term.create": {
        const projectKey = await resolveProject(p.projectPath);
        return manager.create({ projectKey, cols: size(p)?.cols, rows: size(p)?.rows });
      }
      case "term.attach":
        return await manager.attach(str(p.id, 64, "id"), size(p));
      case "term.poll": {
        const projectKey = await resolveProject(p.projectPath);
        return await manager.poll({
          clientId: typeof p.clientId === "string" ? p.clientId.slice(0, 64) : undefined,
          projectKey,
          cursors: cursors(p.cursors),
          rev: p.rev,
          timeoutMs: p.timeoutMs,
        });
      }
      case "term.input":
        manager.input(str(p.id, 64, "id"), str(p.data, 65_536, "data"));
        return { ok: true };
      case "term.resize": {
        const s = size(p);
        if (!s) throw new TerminalError("INVALID", "cols and rows are required");
        manager.resize(str(p.id, 64, "id"), s.cols, s.rows);
        return { ok: true };
      }
      case "term.clear":
        manager.clear(str(p.id, 64, "id"));
        return { ok: true };
      case "term.rename":
        return manager.rename(str(p.id, 64, "id"), p.title ? str(p.title, 200, "title").trim() : null);
      case "term.setActive":
        manager.setActive(await resolveProject(p.projectPath), p.id === null ? null : str(p.id, 64, "id"));
        return { ok: true };
      case "term.move":
        manager.move(str(p.id, 64, "id"), Number(p.index) || 0);
        return { ok: true };
      case "term.restart":
        await manager.restart(str(p.id, 64, "id"));
        return { ok: true };
      case "term.close":
        return await manager.close(str(p.id, 64, "id"), p.force === true);
      case "term.closeProject":
        return await manager.closeProject(await resolveProject(p.projectPath));
      default:
        throw new TerminalError("UNSUPPORTED", `unknown channel ${channel}`);
    }
  } catch (err) {
    if (err instanceof TerminalError) {
      const e = new Error(err.message);
      e.code = err.code;
      throw e;
    }
    throw err;
  }
}

// ---- lifecycle ------------------------------------------------------------

function onSettingsChanged() {
  void pi.plugin.getSettings().then((raw) => {
    settings = normalizeSettings(raw);
  });
}

async function onLoad() {
  settings = normalizeSettings(await pi.plugin.getSettings());
  const dataPath = await pi.plugin.getDataPath();
  manager = new TerminalManager({
    pty: loadPty(),
    store: new Store(path.join(dataPath, "terminals")),
    settings: () => settings,
    spawnSpec,
    log: (msg) => console.error(msg),
  });
  manager.restore();
  manager.start();

  // If the process goes away without onUnload (crash, forced kill of the host
  // bridge), still take every shell tree down with it.
  exitGuard = () => manager?.killAllSync();
  process.on("exit", exitGuard);
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.once(sig, () => {
      void (manager ? manager.shutdown(800) : Promise.resolve()).finally(() => process.exit(0));
    });
  }

  pi.events.on("plugin:settingsChanged", onSettingsChanged);

  await pi.commands.register({
    id: "pi-terminal.open",
    title: "Terminal: Show Terminal",
    keywords: ["terminal", "shell", "console", "zsh", "bash"],
    run: async () => {
      await pi.ui.revealView({ viewId: VIEW_ID, location: "show" });
    },
  });
  await pi.commands.register({
    id: "pi-terminal.new",
    title: "Terminal: New Terminal in Project",
    keywords: ["terminal", "new", "shell", "tab"],
    run: async () => {
      await pi.ui.revealView({ viewId: VIEW_ID, location: `new:${Date.now()}` });
    },
  });
}

async function onUnload() {
  pi.events.off("plugin:settingsChanged", onSettingsChanged);
  const m = manager;
  if (!m) return;
  // The host gives unload 5s (1.5s during app quit); stay inside the shorter one.
  await m.shutdown(1200);
  if (exitGuard) process.off("exit", exitGuard);
  manager = null;
}

module.exports = { onLoad, onUnload, onPanelInvoke, _internal: { normalizeSettings, resolveProject } };
