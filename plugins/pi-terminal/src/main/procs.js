"use strict";

const { execFile, execFileSync } = require("node:child_process");

/**
 * Process-table helpers (macOS / Linux, via `ps`). Used to:
 *  - find every process a shell started, so closing a terminal leaves no orphans;
 *  - name the foreground program for tab titles and close confirmation;
 *  - read a shell's working directory when it does not report it itself.
 */

/** @typedef {{ pid: number, ppid: number, comm: string }} ProcRow */

function parsePs(text) {
  /** @type {ProcRow[]} */
  const rows = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), comm: m[3].trim() });
  }
  return rows;
}

const PS_ARGS = ["-A", "-o", "pid=,ppid=,comm="];

/** Synchronous snapshot; used on the shutdown path where we cannot await. */
function snapshotSync() {
  try {
    return parsePs(execFileSync("ps", PS_ARGS, { encoding: "utf8", timeout: 1000 }));
  } catch {
    return [];
  }
}

/** @returns {Promise<ProcRow[]>} */
function snapshot() {
  return new Promise((resolve) => {
    execFile("ps", PS_ARGS, { encoding: "utf8", timeout: 2000 }, (err, stdout) => resolve(err ? [] : parsePs(stdout)));
  });
}

/** Map ppid -> children for one snapshot. */
function childIndex(rows) {
  const index = new Map();
  for (const row of rows) {
    if (!index.has(row.ppid)) index.set(row.ppid, []);
    index.get(row.ppid).push(row);
  }
  return index;
}

/** All descendants of `rootPid` (not including it), parents before children. */
function descendants(rows, rootPid, index = childIndex(rows)) {
  const out = [];
  const queue = [rootPid];
  const seen = new Set(queue);
  while (queue.length) {
    for (const child of index.get(queue.shift()) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

/**
 * The program the user is "in": the most recently started leaf below the shell,
 * or null when the shell is idle at its prompt.
 */
function foregroundName(rows, shellPid, index) {
  const below = descendants(rows, shellPid, index);
  if (!below.length) return null;
  const leaf = below[below.length - 1];
  return baseName(leaf.comm);
}

function baseName(comm) {
  const name = comm.split("/").pop() || comm;
  return name.replace(/^-/, "");
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

function signal(pid, sig) {
  try {
    process.kill(pid, sig);
    return true;
  } catch {
    return false;
  }
}

/** Working directory of `pid` via lsof (macOS has no /proc). */
/** @returns {Promise<string | null>} */
function cwdOf(pid) {
  if (process.platform === "linux") {
    try {
      return Promise.resolve(require("node:fs").readlinkSync(`/proc/${pid}/cwd`));
    } catch {
      return Promise.resolve(null);
    }
  }
  return new Promise((resolve) => {
    execFile("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8", timeout: 2000 }, (err, stdout) => {
      if (err) return resolve(null);
      const line = stdout.split("\n").find((l) => l.startsWith("n"));
      resolve(line ? line.slice(1) : null);
    });
  });
}

module.exports = { parsePs, snapshot, snapshotSync, childIndex, descendants, foregroundName, isAlive, signal, cwdOf, baseName };
