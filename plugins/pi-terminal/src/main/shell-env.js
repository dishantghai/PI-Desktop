"use strict";

const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");

/**
 * Which shell to start and with what environment.
 *
 * The plugin process deliberately receives a minimal environment from the host
 * (no provider keys or app secrets), and the shell is built from that, not from
 * anything wider. Starting it as a login shell lets the user's own profile
 * (/etc/zprofile path_helper, ~/.zprofile, ~/.zshrc …) restore their real PATH,
 * exactly like Terminal.app does.
 */

function resolveShell(configured) {
  const candidates = [configured, safeUserShell(), process.env.SHELL, "/bin/zsh", "/bin/bash", "/bin/sh"];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim() && path.isAbsolute(candidate.trim())) {
      try {
        fs.accessSync(candidate.trim(), fs.constants.X_OK);
        return candidate.trim();
      } catch {
        // try the next one
      }
    }
  }
  return "/bin/sh";
}

function safeUserShell() {
  try {
    return os.userInfo().shell || null;
  } catch {
    return null;
  }
}

/** Split a user-entered argument string on whitespace, honouring simple quotes. */
function parseArgs(text) {
  if (Array.isArray(text)) return text.map(String);
  if (typeof text !== "string" || !text.trim()) return null;
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(text))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

function shellArgs(shell, configured) {
  const parsed = parseArgs(configured);
  if (parsed) return parsed;
  // Login shell by default (macOS convention); fish and nu understand -l too.
  return ["-l"];
}

function buildEnv({ shell, version }) {
  const base = process.env;
  const env = {};
  for (const key of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE"]) {
    if (base[key]) env[key] = base[key];
  }
  let user = null;
  try {
    user = os.userInfo();
  } catch {
    // ignore
  }
  env.HOME ??= user?.homedir ?? os.homedir();
  env.USER ??= user?.username;
  env.LOGNAME ??= env.USER;
  env.PATH ??= "/usr/bin:/bin:/usr/sbin:/sbin";
  // Apps launched from Finder get no LANG; without it zsh mangles UTF-8 input.
  if (!env.LANG && !env.LC_ALL && !env.LC_CTYPE) env.LANG = "en_US.UTF-8";
  env.SHELL = shell;
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.TERM_PROGRAM = "PI-Desktop";
  env.TERM_PROGRAM_VERSION = version;
  env.PI_DESKTOP_TERMINAL = "1";
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  return env;
}

module.exports = { resolveShell, shellArgs, buildEnv, parseArgs };
