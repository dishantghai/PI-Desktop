import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { themeFor } from "./theme.js";
import { keyAction } from "./keys.js";

const bridge = window.pluginBridge;
const call = (channel, payload) => bridge.invoke(channel, payload);
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const clientId = crypto.randomUUID();
const state = {
  projectPath: undefined,
  projectKey: null,
  config: null,
  base: "dark",
  sessions: [],
  activeId: null,
  rev: 0,
  pollGen: 0,
  stopped: false,
};
/** @type {Map<string, View>} */
const views = new Map();

/**
 * @typedef {object} View
 * @property {string} id
 * @property {Terminal} term
 * @property {FitAddon} fit
 * @property {SearchAddon} search
 * @property {HTMLElement} el
 * @property {number} seq
 * @property {boolean} attached
 * @property {WebglAddon | null} webgl
 * @property {number} pending   characters handed to xterm but not yet parsed
 */

// ---- bootstrap ------------------------------------------------------------

async function init() {
  state.config = await call("term.config");
  applyAppearance(await call("app.getAppearance").catch(() => null));
  bridge.on("appearance:changed", applyAppearance);
  bridge.on("workspace:changed", (ws) => void switchProject(ws && !ws.remote ? ws.path : null));
  bridge.on("session:activated", (snap) => {
    if (snap?.projectPath) void switchProject(snap.projectPath);
  });
  bridge.on("view:open", (payload) => void handleLocation(payload?.path));
  window.addEventListener("focus", () => void refreshConfig());
  new ResizeObserver(() => fitActive()).observe($("stage"));
  wireChrome();

  await switchProject(await currentProject());
  const initial = new URLSearchParams(location.search).get("piViewOpen");
  if (initial) await handleLocation(initial);
}

async function currentProject() {
  const snap = await call("session.getActive").catch(() => null);
  if (snap?.projectPath) return snap.projectPath;
  const ws = await call("workspace.get").catch(() => null);
  return ws && !ws.remote ? ws.path : null;
}

async function refreshConfig() {
  const next = await call("term.config").catch(() => null);
  if (!next) return;
  state.config = next;
  for (const v of views.values()) applyOptions(v.term);
  fitActive();
}

async function handleLocation(loc) {
  if (typeof loc !== "string") return;
  if (loc.startsWith("new")) await createTerminal();
  else if (!state.activeId) await createTerminal();
  else views.get(state.activeId)?.term.focus();
}

// ---- project switching ----------------------------------------------------

async function switchProject(projectPath) {
  if (projectPath === state.projectPath) return;
  state.projectPath = projectPath;
  for (const id of [...views.keys()]) disposeView(id);
  state.activeId = null;
  state.rev = 0;
  let list;
  try {
    list = await call("term.list", { projectPath });
  } catch (err) {
    showError(`Cannot open terminals here: ${message(err)}`);
    return;
  }
  if (projectPath !== state.projectPath) return; // switched again meanwhile
  state.projectKey = list.projectKey;
  $("project").textContent = list.projectKey.split("/").filter(Boolean).pop() || "~";
  $("project").title = list.projectKey;
  await applyList(list, true);
  restartPoll();
}

async function applyList(list, initial = false) {
  state.rev = list.rev;
  state.sessions = list.sessions;
  const ids = new Set(list.sessions.map((s) => s.id));
  for (const id of [...views.keys()]) if (!ids.has(id)) disposeView(id);
  if (!state.activeId || !ids.has(state.activeId)) {
    const next = (list.active && ids.has(list.active) ? list.active : list.sessions[0]?.id) ?? null;
    if (next) await activate(next);
    else {
      state.activeId = null;
      if (initial && document.visibilityState === "visible") return void (await createTerminal());
    }
  }
  renderTabs();
}

// ---- terminals ------------------------------------------------------------

function size() {
  const v = state.activeId && views.get(state.activeId);
  return v ? { cols: v.term.cols, rows: v.term.rows } : { cols: 100, rows: 30 };
}

async function createTerminal() {
  try {
    const meta = await call("term.create", { projectPath: state.projectPath, ...size() });
    if (!state.sessions.some((s) => s.id === meta.id)) state.sessions.push(meta);
    await activate(meta.id);
    renderTabs();
  } catch (err) {
    showError(message(err));
  }
}

async function activate(id) {
  const previous = state.activeId && views.get(state.activeId);
  state.activeId = id;
  renderTabs();
  if (previous && previous.id !== id) {
    previous.el.hidden = true;
    dropWebgl(previous);
  }
  const v = views.get(id) ?? (await createView(id));
  if (!v || state.activeId !== id) return;
  v.el.hidden = false;
  useWebgl(v);
  fitActive();
  v.term.focus();
  call("term.setActive", { projectPath: state.projectPath, id }).catch(() => {});
}

function applyOptions(term) {
  const s = state.config.settings;
  term.options.fontFamily = s.fontFamily || '"SF Mono", Menlo, Monaco, "JetBrains Mono", monospace';
  term.options.fontSize = s.fontSize;
  term.options.cursorStyle = s.cursorStyle;
  term.options.cursorBlink = s.cursorBlink;
  term.options.macOptionIsMeta = s.macOptionIsMeta;
  term.options.scrollback = s.scrollback;
  term.options.theme = themeFor(state.base);
}

async function createView(id) {
  const el = document.createElement("div");
  el.className = "term";
  el.hidden = id !== state.activeId;
  $("stage").appendChild(el);
  const term = new Terminal({
    allowProposedApi: true,
    convertEol: false,
    drawBoldTextInBrightColors: true,
    macOptionClickForcesSelection: true,
    rightClickSelectsWord: true,
    scrollback: state.config.settings.scrollback,
  });
  applyOptions(term);
  const fit = new FitAddon();
  const search = new SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  term.loadAddon(
    new WebLinksAddon((event, uri) => {
      if (/^https?:\/\//i.test(uri)) call("shell.openExternal", { url: uri }).catch((err) => showError(message(err)));
    }),
  );
  term.open(el);
  /** @type {View} */
  const v = { id, term, fit, search, el, seq: 0, attached: false, webgl: null, pending: 0 };
  views.set(id, v);
  try {
    fit.fit();
  } catch {
    // hidden element: fitted when shown
  }

  term.onData((data) => sendInput(id, data));
  term.onBinary((data) => sendInput(id, data));
  term.onResize(({ cols, rows }) => scheduleResize(id, cols, rows));
  term.onSelectionChange(() => {
    if (state.config.settings.copyOnSelect && term.hasSelection()) copy(term.getSelection());
  });
  term.attachCustomKeyEventHandler((e) => onKey(v, e));
  search.onDidChangeResults?.(({ resultIndex, resultCount }) => {
    $("find-count").textContent = resultCount ? `${resultIndex + 1} of ${resultCount}` : "No results";
  });

  await attach(v);
  restartPoll(); // the long-poll must now watch this terminal too
  return v;
}

async function attach(v) {
  try {
    const snap = await call("term.attach", { id: v.id, cols: v.term.cols, rows: v.term.rows });
    if (!views.has(v.id)) return;
    v.term.reset();
    v.term.write(snap.data);
    v.seq = snap.seq;
    v.attached = true;
  } catch (err) {
    showError(message(err));
  }
}

function disposeView(id) {
  const v = views.get(id);
  if (!v) return;
  views.delete(id);
  dropWebgl(v);
  v.term.dispose();
  v.el.remove();
}

function useWebgl(v) {
  if (v.webgl) return;
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => dropWebgl(v));
    v.term.loadAddon(webgl);
    v.webgl = webgl;
  } catch {
    v.webgl = null; // DOM renderer fallback
  }
}

function dropWebgl(v) {
  try {
    v.webgl?.dispose();
  } catch {
    // already gone
  }
  v.webgl = null;
}

function fitActive() {
  const v = state.activeId && views.get(state.activeId);
  if (!v || v.el.hidden) return;
  try {
    v.fit.fit();
  } catch {
    // not laid out yet
  }
}

// ---- input / resize -------------------------------------------------------

const inputQueue = new Map();
let inputChain = Promise.resolve();
let inputScheduled = false;

function sendInput(id, data) {
  inputQueue.set(id, (inputQueue.get(id) ?? "") + data);
  if (inputScheduled) return;
  inputScheduled = true;
  queueMicrotask(() => {
    inputScheduled = false;
    const batch = [...inputQueue.entries()];
    inputQueue.clear();
    for (const [tid, text] of batch) {
      for (let i = 0; i < text.length; i += 60_000) {
        const chunk = text.slice(i, i + 60_000);
        // Strictly ordered: keystrokes must reach the shell in the order typed.
        inputChain = inputChain.then(() => call("term.input", { id: tid, data: chunk })).catch((err) => showError(message(err)));
      }
    }
  });
}

const resizeTimers = new Map();
function scheduleResize(id, cols, rows) {
  clearTimeout(resizeTimers.get(id));
  resizeTimers.set(
    id,
    setTimeout(() => call("term.resize", { id, cols, rows }).catch(() => {}), 60),
  );
}

// ---- output long-poll -----------------------------------------------------

function restartPoll() {
  const gen = ++state.pollGen;
  void pollLoop(gen);
}

async function pollLoop(gen) {
  let failures = 0;
  while (gen === state.pollGen && !state.stopped) {
    const cursors = {};
    for (const v of views.values()) if (v.attached) cursors[v.id] = v.seq;
    try {
      const r = await call("term.poll", { projectPath: state.projectPath, clientId, cursors, rev: state.rev, timeoutMs: 20_000 });
      if (gen !== state.pollGen) return;
      failures = 0;
      if (r.closed) {
        state.stopped = true;
        showError("The terminal service stopped. Reopen the view after the plugin reloads.");
        return;
      }
      await applyUpdates(r);
    } catch (err) {
      if (gen !== state.pollGen) return;
      failures++;
      if (failures === 3) showError(`Lost connection to the terminal service: ${message(err)}`);
      await sleep(Math.min(5000, 250 * 2 ** failures));
    }
  }
}

async function applyUpdates(r) {
  const waits = [];
  for (const [id, u] of Object.entries(r.updates || {})) {
    const v = views.get(id);
    if (!v) continue;
    if (u.gone) {
      disposeView(id);
      continue;
    }
    if (u.reset) {
      await attach(v);
      continue;
    }
    if (u.data) {
      v.pending += u.data.length;
      v.term.write(u.data, () => {
        v.pending -= u.data.length;
      });
      v.seq = u.seq;
      // Backpressure: do not fetch more while xterm still has a lot to parse.
      if (v.pending > 1_000_000) waits.push(new Promise((res) => v.term.write("", res)));
    }
  }
  if (r.list) await applyList(r.list);
  if (waits.length) await Promise.all(waits);
}

// ---- tabs -----------------------------------------------------------------

function renderTabs() {
  const host = $("tabs");
  host.replaceChildren();
  for (const s of state.sessions) {
    const tab = document.createElement("div");
    tab.className = "tab";
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", String(s.id === state.activeId));
    tab.tabIndex = s.id === state.activeId ? 0 : -1;
    tab.draggable = true;
    tab.title = `${s.title}\n${s.cwd}`;
    const dot = document.createElement("span");
    dot.className = `dot ${s.status === "exited" ? "exited" : s.status === "dormant" ? "dormant" : s.foreground ? "busy" : ""}`;
    const label = document.createElement("span");
    label.className = "label";
    label.textContent = s.title;
    const x = document.createElement("button");
    x.className = "x";
    x.textContent = "×";
    x.title = "Close terminal (⌘W)";
    x.setAttribute("aria-label", `Close ${s.title}`);
    x.addEventListener("click", (e) => {
      e.stopPropagation();
      void closeTerminal(s.id);
    });
    tab.append(dot, label, x);
    tab.addEventListener("click", () => void activate(s.id));
    tab.addEventListener("auxclick", (e) => {
      if (e.button === 1) void closeTerminal(s.id);
    });
    tab.addEventListener("dblclick", () => startRename(s.id, label));
    tab.addEventListener("dragstart", (e) => e.dataTransfer.setData("text/x-pi-term", s.id));
    tab.addEventListener("dragover", (e) => e.preventDefault());
    tab.addEventListener("drop", (e) => {
      e.preventDefault();
      const dragged = e.dataTransfer.getData("text/x-pi-term");
      const index = state.sessions.findIndex((t) => t.id === s.id);
      if (dragged && dragged !== s.id) call("term.move", { id: dragged, index }).catch(() => {});
    });
    host.appendChild(tab);
  }
  $("empty").hidden = state.sessions.length > 0;
}

function startRename(id, label) {
  const s = state.sessions.find((t) => t.id === id);
  if (!s) return;
  const input = document.createElement("input");
  input.value = s.customTitle ?? s.title;
  input.setAttribute("aria-label", "Terminal name");
  label.replaceWith(input);
  input.select();
  const done = (save) => {
    if (save) call("term.rename", { id, title: input.value.trim() || null }).catch((err) => showError(message(err)));
    renderTabs();
    views.get(state.activeId)?.term.focus();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") done(true);
    if (e.key === "Escape") done(false);
  });
  input.addEventListener("blur", () => done(true), { once: true });
}

async function closeTerminal(id) {
  try {
    const r = await call("term.close", { id });
    if (r.needsConfirm) {
      const s = state.sessions.find((t) => t.id === id);
      confirmBar(`“${s?.title ?? "Terminal"}” is still running ${r.processes.join(", ")}. Terminate it?`, async () => {
        await call("term.close", { id, force: true });
      });
    }
  } catch (err) {
    showError(message(err));
  }
}

function cycle(delta) {
  const i = state.sessions.findIndex((s) => s.id === state.activeId);
  if (i < 0 || state.sessions.length < 2) return;
  void activate(state.sessions[(i + delta + state.sessions.length) % state.sessions.length].id);
}

// ---- keyboard -------------------------------------------------------------

function onKey(v, e) {
  const action = keyAction(e, { hasSelection: v.term.hasSelection(), optionIsMeta: state.config.settings.macOptionIsMeta });
  if (!action) return true;
  if (e.type !== "keydown") return false;
  switch (action.kind) {
    case "send":
      e.preventDefault();
      sendInput(v.id, action.data);
      break;
    case "copy":
      copy(v.term.getSelection());
      break;
    case "paste":
      break; // the browser's paste event reaches xterm (bracketed paste aware)
    case "clear":
      v.term.clear();
      call("term.clear", { id: v.id }).catch(() => {});
      break;
    case "find":
      openFind();
      break;
    case "new":
      void createTerminal();
      break;
    case "close":
      void closeTerminal(v.id);
      break;
    case "tab":
      if (state.sessions[action.index]) void activate(state.sessions[action.index].id);
      break;
    case "cycle":
      cycle(action.delta);
      break;
    case "selectAll":
      v.term.selectAll();
      break;
    default:
      break;
  }
  return false;
}

async function copy(text) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    await call("clipboard.writeText", { text }).catch((err) => showError(message(err)));
  }
}

// ---- chrome: menu, find, confirm, errors ----------------------------------

function wireChrome() {
  $("new").addEventListener("click", () => void createTerminal());
  $("empty-new").addEventListener("click", () => void createTerminal());
  const pop = $("menu-pop");
  $("menu").addEventListener("click", (e) => {
    e.stopPropagation();
    pop.hidden = !pop.hidden;
  });
  document.addEventListener("click", () => {
    pop.hidden = true;
  });
  pop.addEventListener("click", (e) => {
    const action = e.target.closest("button")?.dataset.action;
    pop.hidden = true;
    const v = state.activeId && views.get(state.activeId);
    if (action === "clear" && v) {
      v.term.clear();
      call("term.clear", { id: v.id }).catch(() => {});
    } else if (action === "find") openFind();
    else if (action === "rename" && v) {
      const label = document.querySelector('.tab[aria-selected="true"] .label');
      if (label) startRename(v.id, label);
    } else if (action === "restart" && v) call("term.restart", { id: v.id }).catch((err) => showError(message(err)));
    else if (action === "close-all" && state.sessions.length) {
      confirmBar(`Close all ${state.sessions.length} terminal(s) in this project and end their processes?`, () =>
        call("term.closeProject", { projectPath: state.projectPath }),
      );
    }
  });

  const input = $("find-input");
  const opts = () => ({
    decorations: {
      matchBackground: state.base === "light" ? "#ffe58f" : "#5c4b00",
      activeMatchBackground: state.base === "light" ? "#ffb300" : "#b38600",
      matchOverviewRuler: "#888888",
      activeMatchColorOverviewRuler: "#ffb300",
    },
  });
  const run = (back) => {
    const v = views.get(state.activeId);
    if (!v || !input.value) return;
    back ? v.search.findPrevious(input.value, opts()) : v.search.findNext(input.value, opts());
  };
  input.addEventListener("input", () => run(false));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") run(e.shiftKey);
    if (e.key === "Escape") closeFind();
  });
  $("find-next").addEventListener("click", () => run(false));
  $("find-prev").addEventListener("click", () => run(true));
  $("find-close").addEventListener("click", closeFind);
}

function openFind() {
  $("find").hidden = false;
  const v = views.get(state.activeId);
  const sel = v?.term.getSelection();
  if (sel && !sel.includes("\n")) $("find-input").value = sel;
  $("find-input").select();
  fitActive();
}

function closeFind() {
  $("find").hidden = true;
  const v = views.get(state.activeId);
  v?.search.clearDecorations();
  fitActive();
  v?.term.focus();
}

function confirmBar(text, onYes) {
  const bar = $("confirm");
  $("confirm-text").textContent = text;
  bar.hidden = false;
  fitActive();
  const finish = async (yes) => {
    bar.hidden = true;
    $("confirm-yes").onclick = null;
    $("confirm-no").onclick = null;
    fitActive();
    if (yes) await Promise.resolve(onYes()).catch((err) => showError(message(err)));
    views.get(state.activeId)?.term.focus();
  };
  $("confirm-yes").onclick = () => void finish(true);
  $("confirm-no").onclick = () => void finish(false);
  $("confirm-no").focus();
}

let errorTimer = null;
function showError(text) {
  const el = $("error");
  el.textContent = text;
  el.hidden = false;
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => {
    el.hidden = true;
  }, 5000);
}

function message(err) {
  return err?.message ? String(err.message).replace(/^Error:\s*/, "") : String(err);
}

function applyAppearance(appearance) {
  const base = appearance?.base === "light" ? "light" : appearance?.base === "dark" ? "dark" : matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  state.base = base;
  document.documentElement.dataset.base = base;
  for (const v of views.values()) v.term.options.theme = themeFor(base);
}

init().catch((err) => showError(`Terminal failed to start: ${message(err)}`));
