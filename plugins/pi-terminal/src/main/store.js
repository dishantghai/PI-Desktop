"use strict";

const fs = require("node:fs");
const path = require("node:path");

/**
 * On-disk state under the plugin's private data directory:
 *
 *   terminals.json            layout: which terminals exist, per project, titles, cwd
 *   scrollback/<id>.ansi      serialized screen + scrollback of each terminal
 *
 * Writes are atomic (temp file + rename) so a crash mid-write never leaves a
 * truncated state file behind.
 */

const STATE_VERSION = 1;
const ID_RE = /^[a-z0-9-]{8,64}$/;

class Store {
  constructor(dir) {
    this.dir = dir;
    this.scrollDir = path.join(dir, "scrollback");
    fs.mkdirSync(this.scrollDir, { recursive: true });
  }

  get statePath() {
    return path.join(this.dir, "terminals.json");
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
      if (raw?.version !== STATE_VERSION || !Array.isArray(raw.sessions)) return emptyState();
      return {
        version: STATE_VERSION,
        sessions: raw.sessions.filter((s) => s && typeof s.id === "string" && ID_RE.test(s.id) && typeof s.projectKey === "string"),
        active: raw.active && typeof raw.active === "object" ? raw.active : {},
      };
    } catch {
      return emptyState();
    }
  }

  save(state) {
    writeAtomic(this.statePath, JSON.stringify({ ...state, version: STATE_VERSION }, null, 2));
  }

  readScrollback(id) {
    if (!ID_RE.test(id)) return null;
    try {
      return fs.readFileSync(path.join(this.scrollDir, `${id}.ansi`), "utf8");
    } catch {
      return null;
    }
  }

  writeScrollback(id, text) {
    if (!ID_RE.test(id)) return;
    writeAtomic(path.join(this.scrollDir, `${id}.ansi`), text);
  }

  removeScrollback(id) {
    if (!ID_RE.test(id)) return;
    fs.rmSync(path.join(this.scrollDir, `${id}.ansi`), { force: true });
  }

  /** Delete scrollback files no saved terminal refers to (crash leftovers). */
  prune(keepIds) {
    const keep = new Set(keepIds);
    for (const name of safeReaddir(this.scrollDir)) {
      const id = name.replace(/\.ansi(\.tmp-\d+)?$/, "");
      if (!keep.has(id) || name.includes(".tmp-")) fs.rmSync(path.join(this.scrollDir, name), { force: true });
    }
  }
}

function emptyState() {
  return { version: STATE_VERSION, sessions: [], active: {} };
}

function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

module.exports = { Store, ID_RE };
