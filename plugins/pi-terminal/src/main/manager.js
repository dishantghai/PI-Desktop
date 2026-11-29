"use strict";

const crypto = require("node:crypto");
const { TerminalSession, sleep } = require("./session");
const procs = require("./procs");

const MAX_PER_PROJECT = 16;
const MAX_TOTAL = 48;
const MAX_POLL_CHARS = 512 * 1024;
const MAX_POLL_WAIT_MS = 20_000; // host panel calls time out at 30s
const FG_SCAN_MS = 1500;
const CLIENT_IDLE_MS = 5000;

class TerminalError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * Owns every terminal of the plugin process.
 *
 * Views are clients: they create, attach, send input, and long-poll for output
 * (the panel bridge has request/response calls only, no plugin→view push).
 * Terminals keep running while no view is open; they end when the user closes
 * them or the plugin unloads (app quit, disable, reload).
 */
class TerminalManager {
  /**
   * @param {object} o
   * @param {object} o.pty           node-pty module
   * @param {import("./store").Store | null} o.store
   * @param {() => object} o.settings
   * @param {() => { file: string, args: string[], env: object }} o.spawnSpec
   * @param {(msg: string) => void} [o.log]
   */
  constructor(o) {
    this.pty = o.pty;
    this.store = o.store;
    this.settings = o.settings;
    this.spawnSpec = o.spawnSpec;
    this.log = o.log ?? (() => {});
    /** @type {Map<string, TerminalSession>} */
    this.sessions = new Map();
    /** project -> active terminal id */
    this.active = {};
    this.rev = 1;
    /** @type {Set<{ check: () => object | null, resolve: (v: object) => void, timer: NodeJS.Timeout }>} */
    this.waiters = new Set();
    this.notifyTimer = null;
    this.persistTimer = null;
    this.fgTimer = null;
    this.lastPollAt = 0;
    this.closed = false;
  }

  // ---- lifecycle --------------------------------------------------------

  restore() {
    const s = this.settings();
    if (!this.store || s.restore === "off") {
      this.store?.prune([]);
      return 0;
    }
    const state = this.store.load();
    for (const saved of state.sessions.slice(0, MAX_TOTAL)) {
      const snapshot = s.restore === "full" ? this.store.readScrollback(saved.id) : null;
      this.add(
        new TerminalSession({
          id: saved.id,
          projectKey: saved.projectKey,
          cwd: saved.cwd,
          customTitle: saved.customTitle,
          createdAt: saved.createdAt,
          order: saved.order,
          cols: saved.cols,
          rows: saved.rows,
          restoredSnapshot: snapshot,
          restoredAt: saved.savedAt,
          ...this.sessionDeps(),
        }),
      );
    }
    this.active = { ...state.active };
    this.store.prune([...this.sessions.keys()]);
    return this.sessions.size;
  }

  start() {
    if (!this.fgTimer) {
      this.fgTimer = setInterval(() => void this.scanForeground(), FG_SCAN_MS);
      this.fgTimer.unref?.();
    }
  }

  /**
   * Clean shutdown within a fixed budget: save layout + scrollback, hang up
   * every shell, wait for the process trees to exit, SIGKILL whatever is left.
   */
  async shutdown(budgetMs = 1200) {
    if (this.closed) return;
    this.closed = true;
    const started = Date.now();
    clearInterval(this.fgTimer);
    clearTimeout(this.persistTimer);
    clearTimeout(this.notifyTimer);
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      w.resolve({ rev: this.rev, closed: true, updates: {} });
    }
    this.waiters.clear();
    // One last cwd read so a `cd` just before quitting is not lost (bounded: lsof per shell).
    await Promise.race([
      Promise.all([...this.sessions.values()].map((s) => s.refreshCwd().catch(() => {}))),
      sleep(Math.min(400, budgetMs / 3)),
    ]);
    try {
      this.persistNow();
    } catch (err) {
      this.log(`terminal: could not save state: ${err?.message ?? err}`);
    }
    const rows = procs.snapshotSync();
    const pids = [];
    for (const session of this.sessions.values()) pids.push(...session.beginTerminate(rows));
    const deadline = started + Math.max(200, budgetMs - 150);
    while (Date.now() < deadline && pids.some(procs.isAlive)) await sleep(30);
    const killed = TerminalSession.forceKill(pids);
    if (killed) this.log(`terminal: force-killed ${killed} process(es) that ignored SIGHUP`);
    for (const session of this.sessions.values()) session.dispose();
  }

  /** Last-resort synchronous kill (process 'exit' handler): no orphans even if unload was skipped. */
  killAllSync() {
    const rows = procs.snapshotSync();
    for (const session of this.sessions.values()) {
      if (!session.pty) continue;
      const pids = [session.pty.pid, ...procs.descendants(rows, session.pty.pid).map((r) => r.pid)];
      for (const pid of pids) procs.signal(pid, "SIGKILL");
    }
  }

  // ---- operations --------------------------------------------------------

  list(projectKey) {
    return {
      rev: this.rev,
      active: this.active[projectKey] ?? null,
      sessions: [...this.sessions.values()]
        .filter((s) => s.projectKey === projectKey)
        .sort((a, b) => a.order - b.order)
        .map((s) => s.meta()),
    };
  }

  create({ projectKey, cwd, cols, rows }) {
    this.assertOpen();
    const inProject = [...this.sessions.values()].filter((s) => s.projectKey === projectKey).length;
    if (inProject >= MAX_PER_PROJECT) throw new TerminalError("LIMIT", `at most ${MAX_PER_PROJECT} terminals per project`);
    if (this.sessions.size >= MAX_TOTAL) throw new TerminalError("LIMIT", `at most ${MAX_TOTAL} terminals in total`);
    const session = new TerminalSession({
      id: crypto.randomUUID(),
      projectKey,
      cwd: cwd || projectKey,
      cols,
      rows,
      ...this.sessionDeps(),
    });
    this.add(session);
    session.spawn();
    this.active[projectKey] = session.id;
    this.changed(true);
    return session.meta();
  }

  async attach(id, size) {
    const session = this.get(id);
    if (size) session.resize(size.cols, size.rows);
    if (session.status === "dormant") session.spawn();
    const snap = await session.snapshot();
    return { ...snap, meta: session.meta() };
  }

  input(id, data) {
    this.get(id).write(data);
  }

  resize(id, cols, rows) {
    this.get(id).resize(cols, rows);
  }

  clear(id) {
    this.get(id).clear();
    this.schedulePersist();
  }

  rename(id, title) {
    const session = this.get(id);
    session.customTitle = title ? title.slice(0, 80) : null;
    this.changed(true);
    return session.meta();
  }

  setActive(projectKey, id) {
    if (id !== null && this.get(id).projectKey !== projectKey) throw new TerminalError("INVALID", "terminal belongs to another project");
    this.active[projectKey] = id;
    this.schedulePersist();
  }

  move(id, toIndex) {
    const session = this.get(id);
    const peers = [...this.sessions.values()].filter((s) => s.projectKey === session.projectKey).sort((a, b) => a.order - b.order);
    const rest = peers.filter((s) => s !== session);
    rest.splice(Math.max(0, Math.min(rest.length, toIndex)), 0, session);
    rest.forEach((s, i) => {
      s.order = i;
    });
    this.changed(true);
  }

  async restart(id) {
    await this.get(id).restart();
    this.changed(true);
  }

  /**
   * Close one terminal. Without `force`, a terminal whose shell is running a
   * program is not closed; the caller gets the program names to confirm.
   */
  async close(id, force) {
    const session = this.get(id);
    if (!force && session.status === "running" && session.pty) {
      const rows = await procs.snapshot();
      const busy = procs.descendants(rows, session.pty.pid).map((r) => procs.baseName(r.comm));
      if (busy.length) return { closed: false, needsConfirm: true, processes: [...new Set(busy)].slice(0, 8) };
    }
    await session.terminate(this.settings().closeGraceMs);
    this.remove(session);
    return { closed: true };
  }

  async closeProject(projectKey) {
    const targets = [...this.sessions.values()].filter((s) => s.projectKey === projectKey);
    await Promise.all(targets.map((s) => s.terminate(this.settings().closeGraceMs)));
    for (const s of targets) this.remove(s);
    return { closed: targets.length };
  }

  /**
   * Long-poll. `cursors` maps terminal id -> last sequence seen. Resolves as
   * soon as any watched terminal has output, the session list changed, or
   * `timeoutMs` elapsed.
   */
  poll({ clientId, projectKey, cursors, rev, timeoutMs }) {
    this.lastPollAt = Date.now();
    if (this.closed) return Promise.resolve({ rev: this.rev, closed: true, updates: {} });
    // A view re-polls when it starts watching another terminal; its previous
    // poll is answered (empty) instead of lingering until its timeout.
    if (clientId) {
      for (const w of this.waiters) {
        if (w.clientId !== clientId) continue;
        clearTimeout(w.timer);
        this.waiters.delete(w);
        w.resolve({ rev: this.rev, updates: {}, superseded: true });
      }
    }
    const check = () => this.collect(projectKey, cursors, rev);
    const immediate = check();
    if (immediate) return Promise.resolve(immediate);
    const wait = Math.min(MAX_POLL_WAIT_MS, Math.max(0, Number(timeoutMs) || MAX_POLL_WAIT_MS));
    return new Promise((resolve) => {
      const waiter = {
        clientId,
        check,
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          resolve({ rev: this.rev, updates: {} });
        }, wait),
      };
      this.waiters.add(waiter);
    });
  }

  // ---- internals ---------------------------------------------------------

  collect(projectKey, cursors, rev) {
    const updates = {};
    let budget = MAX_POLL_CHARS;
    let any = false;
    for (const [id, cursor] of Object.entries(cursors || {})) {
      const session = this.sessions.get(id);
      if (!session) {
        updates[id] = { gone: true };
        any = true;
        continue;
      }
      if (budget <= 0) break;
      const out = session.log.since(cursor, budget);
      if (!out) continue;
      updates[id] = out;
      if (out.data) budget -= out.data.length;
      any = true;
    }
    const listChanged = rev !== this.rev;
    if (!any && !listChanged) return null;
    return { rev: this.rev, updates, ...(listChanged ? { list: this.list(projectKey) } : {}) };
  }

  sessionDeps() {
    return {
      ptyModule: this.pty,
      spawnSpec: this.spawnSpec,
      settings: this.settings,
      onChange: (kind) => this.onSessionChange(kind),
    };
  }

  onSessionChange(kind) {
    if (kind === "exit") {
      // Closing on a clean `exit` matches what users expect from a tab.
      const policy = this.settings().closeOnExit;
      for (const s of [...this.sessions.values()]) {
        if (s.status === "exited" && !s.terminating && (policy === "always" || (policy === "clean" && s.exitCode === 0))) {
          this.remove(s);
        }
      }
    }
    if (kind === "data") {
      this.scheduleNotify();
      this.schedulePersist();
    } else {
      this.changed(true);
    }
  }

  add(session) {
    this.sessions.set(session.id, session);
  }

  remove(session) {
    if (!this.sessions.has(session.id)) return;
    this.sessions.delete(session.id);
    session.dispose();
    this.store?.removeScrollback(session.id);
    if (this.active[session.projectKey] === session.id) {
      const next = [...this.sessions.values()].filter((s) => s.projectKey === session.projectKey).sort((a, b) => a.order - b.order)[0];
      this.active[session.projectKey] = next ? next.id : null;
    }
    this.changed(true);
  }

  get(id) {
    const session = typeof id === "string" ? this.sessions.get(id) : undefined;
    if (!session) throw new TerminalError("NOT_FOUND", "no such terminal");
    return session;
  }

  assertOpen() {
    if (this.closed) throw new TerminalError("CLOSED", "terminal service is shutting down");
  }

  changed(listChanged) {
    if (listChanged) this.rev++;
    this.scheduleNotify();
    this.schedulePersist();
  }

  scheduleNotify() {
    if (this.notifyTimer) return;
    // Coalesce bursts of output into fewer, larger poll responses.
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      for (const w of [...this.waiters]) {
        const result = w.check();
        if (!result) continue;
        clearTimeout(w.timer);
        this.waiters.delete(w);
        w.resolve(result);
      }
    }, 6);
  }

  schedulePersist() {
    if (!this.store || this.closed || this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.persistAsync();
    }, 3000);
    this.persistTimer.unref?.();
  }

  async persistAsync() {
    await Promise.all([...this.sessions.values()].map((s) => s.refreshCwd().catch(() => {})));
    if (this.closed) return;
    try {
      this.persistNow();
    } catch (err) {
      this.log(`terminal: could not save state: ${err?.message ?? err}`);
    }
  }

  persistNow() {
    if (!this.store) return;
    const s = this.settings();
    if (s.restore === "off") return;
    const now = Date.now();
    const sessions = [];
    for (const session of this.sessions.values()) {
      if (s.restore === "full" && session.dirty) {
        this.store.writeScrollback(session.id, session.serializeNow(s.persistLines));
        session.dirty = false;
      }
      sessions.push({
        id: session.id,
        projectKey: session.projectKey,
        cwd: session.cwd,
        customTitle: session.customTitle,
        createdAt: session.createdAt,
        order: session.order,
        cols: session.cols,
        rows: session.rows,
        savedAt: now,
      });
    }
    this.store.save({ sessions, active: this.active });
  }

  async scanForeground() {
    if (this.closed || Date.now() - this.lastPollAt > CLIENT_IDLE_MS) return;
    const running = [...this.sessions.values()].filter((s) => s.pty);
    if (!running.length) return;
    const rows = await procs.snapshot();
    const index = procs.childIndex(rows);
    let changed = false;
    for (const s of running) {
      if (!s.pty) continue;
      const fg = procs.foregroundName(rows, s.pty.pid, index);
      if (fg !== s.foreground) {
        s.foreground = fg;
        changed = true;
      }
    }
    if (changed) this.changed(true);
    // Keep the restore folder fresh so a quit never has to wait on lsof for it.
    await Promise.all(running.map((s) => s.refreshCwd().catch(() => {})));
  }
}

module.exports = { TerminalManager, TerminalError, MAX_PER_PROJECT };
