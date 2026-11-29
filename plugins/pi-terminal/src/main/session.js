"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { Terminal } = require("@xterm/headless");
const { SerializeAddon } = require("@xterm/addon-serialize");
const { OutputLog } = require("./output-log");
const procs = require("./procs");

const MIN_COLS = 2;
const MAX_COLS = 1000;
const MIN_ROWS = 1;
const MAX_ROWS = 500;

function clampSize(cols, rows) {
  const c = Number.isFinite(cols) ? Math.round(cols) : 80;
  const r = Number.isFinite(rows) ? Math.round(rows) : 24;
  return { cols: Math.min(MAX_COLS, Math.max(MIN_COLS, c)), rows: Math.min(MAX_ROWS, Math.max(MIN_ROWS, r)) };
}

function isDir(p) {
  try {
    return typeof p === "string" && path.isAbsolute(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * One terminal: a pty running the user's shell, mirrored into a headless xterm.
 *
 * The headless mirror is what makes the terminal independent of its views: a
 * view that opens late, reloads, or comes back after an app restart receives
 * an exact serialized screen + scrollback instead of a raw byte replay that
 * could start in the middle of an escape sequence.
 *
 * States: "dormant" (restored from disk, shell not started yet — started on
 * first attach), "running", "exited".
 */
class TerminalSession {
  /**
   * @param {object} o
   * @param {string} o.id
   * @param {string} o.projectKey   canonical project directory
   * @param {string} o.cwd          directory to start in
   * @param {object} o.spawnSpec    () => { file, args, env }
   * @param {object} o.ptyModule
   * @param {object} o.settings     () => current settings
   * @param {(kind: "data" | "meta" | "exit") => void} o.onChange
   */
  constructor(o) {
    this.id = o.id;
    this.projectKey = o.projectKey;
    this.cwd = isDir(o.cwd) ? o.cwd : o.projectKey;
    this.customTitle = o.customTitle || null;
    this.oscTitle = null;
    this.createdAt = o.createdAt || Date.now();
    this.order = o.order ?? this.createdAt;
    this.spawnSpec = o.spawnSpec;
    this.ptyModule = o.ptyModule;
    this.settings = o.settings;
    this.onChange = o.onChange;
    this.status = "dormant";
    this.exitCode = null;
    this.pty = null;
    this.shellName = null;
    this.foreground = null;
    this.dirty = false;
    this.cwdFromOsc = false;
    this.terminating = null;

    const s = this.settings();
    const { cols, rows } = clampSize(o.cols, o.rows);
    this.cols = cols;
    this.rows = rows;
    this.log = new OutputLog(s.liveBufferChars);
    this.parsedSeq = 0;
    this.headless = new Terminal({ cols, rows, scrollback: s.scrollback, allowProposedApi: true });
    this.serializer = new SerializeAddon();
    this.headless.loadAddon(this.serializer);
    this.headless.onTitleChange((title) => {
      this.oscTitle = title ? String(title).slice(0, 120) : null;
      this.onChange("meta");
    });
    // OSC 7: shells that report their cwd (file://host/path) keep ours exact.
    this.headless.parser.registerOscHandler(7, (data) => {
      try {
        const url = new URL(data);
        if (url.protocol === "file:") {
          const p = decodeURIComponent(url.pathname);
          if (isDir(p)) {
            this.cwd = p;
            this.cwdFromOsc = true;
          }
        }
      } catch {
        // malformed report: ignore
      }
      return true;
    });

    if (o.restoredSnapshot) {
      const when = o.restoredAt ? new Date(o.restoredAt).toLocaleString() : "the last session";
      this.ingest(o.restoredSnapshot);
      this.ingest(`\r\n\x1b[0m\x1b[2m── restored from ${when} · previous processes ended ──\x1b[0m\r\n`);
      this.dirty = false;
    }
  }

  get title() {
    return this.customTitle || this.foreground || this.oscTitle || this.shellName || "shell";
  }

  meta() {
    return {
      id: this.id,
      title: this.title,
      customTitle: this.customTitle,
      status: this.status,
      exitCode: this.exitCode,
      cwd: this.cwd,
      foreground: this.foreground,
      createdAt: this.createdAt,
      order: this.order,
    };
  }

  /** Output from the pty (or restore) enters the log and the headless mirror. */
  ingest(data) {
    const end = this.log.seq + data.length;
    this.log.append(data);
    this.headless.write(data, () => {
      this.parsedSeq = end;
    });
    this.dirty = true;
  }

  spawn() {
    if (this.status === "running") return;
    const { file, args, env } = this.spawnSpec();
    if (!isDir(this.cwd)) this.cwd = isDir(this.projectKey) ? this.projectKey : env.HOME;
    this.shellName = procs.baseName(file);
    this.exitCode = null;
    this.foreground = null;
    const pty = this.ptyModule.spawn(file, args, {
      name: "xterm-256color",
      cols: this.cols,
      rows: this.rows,
      cwd: this.cwd,
      env,
    });
    this.pty = pty;
    this.status = "running";
    pty.onData((data) => {
      if (this.pty !== pty) return;
      this.ingest(data);
      this.onChange("data");
    });
    pty.onExit(({ exitCode, signal }) => {
      if (this.pty !== pty) return;
      this.pty = null;
      this.status = "exited";
      this.exitCode = exitCode ?? (signal ? 128 + signal : null);
      this.foreground = null;
      if (!this.terminating) {
        this.ingest(`\r\n\x1b[0m\x1b[2m[process exited with code ${this.exitCode ?? "?"} · press Enter to restart]\x1b[0m\r\n`);
      }
      this.onChange("exit");
    });
    this.onChange("meta");
  }

  write(data) {
    if (this.status === "running" && this.pty) {
      this.pty.write(data);
      return;
    }
    if (this.status === "exited" && !this.terminating && /\r/.test(data)) this.restart();
  }

  resize(cols, rows) {
    const size = clampSize(cols, rows);
    if (size.cols === this.cols && size.rows === this.rows) return;
    this.cols = size.cols;
    this.rows = size.rows;
    this.headless.resize(size.cols, size.rows);
    if (this.pty) {
      try {
        this.pty.resize(size.cols, size.rows);
      } catch {
        // pty already closed
      }
    }
  }

  async restart() {
    if (this.status === "running") await this.terminate(this.settings().closeGraceMs);
    this.terminating = null;
    this.ingest("\x1b[0m\r\n");
    this.spawn();
  }

  clear() {
    this.headless.clear();
    this.dirty = true;
  }

  /**
   * Full screen + scrollback as escape sequences, consistent with `seq`.
   * Waits for the mirror to finish parsing what has been ingested so far.
   */
  snapshot(scrollbackLines) {
    return new Promise((resolve) => {
      this.headless.write("", () => {
        resolve({
          data: this.serializer.serialize({ scrollback: scrollbackLines ?? this.settings().scrollback }),
          seq: this.parsedSeq,
          cols: this.cols,
          rows: this.rows,
        });
      });
    });
  }

  /** Synchronous best-effort serialization for the shutdown path. */
  serializeNow(lines) {
    return this.serializer.serialize({ scrollback: lines });
  }

  async refreshCwd() {
    if (this.cwdFromOsc || !this.pty) return;
    const cwd = await procs.cwdOf(this.pty.pid);
    if (cwd && isDir(cwd)) this.cwd = cwd;
  }

  /**
   * Phase 1 of a clean close: record every process the shell owns, then ask
   * the shell to hang up (it forwards SIGHUP to its jobs, like closing a
   * Terminal.app window). Returns the pids to verify in phase 2.
   * @param {import("./procs").ProcRow[]} rows
   */
  beginTerminate(rows) {
    if (!this.pty) return [];
    const shellPid = this.pty.pid;
    const pids = [shellPid, ...procs.descendants(rows, shellPid).map((r) => r.pid)];
    this.terminating = { pids };
    procs.signal(shellPid, "SIGHUP");
    return pids;
  }

  /** Phase 2: anything that ignored the hangup is killed. */
  static forceKill(pids) {
    let killed = 0;
    for (const pid of pids) if (procs.isAlive(pid) && procs.signal(pid, "SIGKILL")) killed++;
    return killed;
  }

  async terminate(graceMs) {
    const pids = this.beginTerminate(await procs.snapshot());
    if (!pids.length) return;
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && pids.some(procs.isAlive)) await sleep(40);
    TerminalSession.forceKill(pids);
  }

  dispose() {
    this.headless.dispose();
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = { TerminalSession, clampSize, isDir, sleep };
