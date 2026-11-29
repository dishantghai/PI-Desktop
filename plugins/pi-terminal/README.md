# Terminal (local.pi-terminal)

A real terminal in PI-Desktop's work panel.

- **Opens in the current project.** New terminals start in the open project's
  folder. Switching project or session shows that project's terminals. With no
  project open, the terminal opens in your home folder.
- **Keeps running when the panel is closed.** Shells live in the plugin
  process, and the view is only a window onto them. Close the view, reopen it,
  or open it beside another session, and you get the same shells with their
  full screen state.
- **Survives restarts.** Tabs, names, working folders and scrollback are saved
  and come back after an app restart (choose **full**, **layout** or **off**
  in settings). A restored tab starts a fresh shell in the folder you left,
  under a "restored" divider. Running programs do not survive a quit, the same
  as Terminal.app and VS Code.
- **Closes cleanly.** Closing a tab, disabling the plugin or quitting the app
  sends the shell SIGHUP (it passes it on to its jobs, like closing a Terminal
  window). After a short grace period, anything still running in that shell's
  process tree is SIGKILLed. Closing a tab whose shell is busy asks first and
  names what is running. A crashed plugin process still takes its shells with
  it, because the kernel hangs up when the pty closes.

Other behaviour:

- Login shell (`$SHELL -l`), so your normal PATH and profile apply.
- Minimal environment: app secrets and provider keys never reach the shell.
- `TERM=xterm-256color`, truecolor, Unicode 11 widths, WebGL rendering with a
  DOM fallback, clickable links.
- Follows the app's light/dark theme.
- Find (⌘F), clear (⌘K), copy with a selection (⌘C; ⌘C with no selection
  never sends ^C), paste (⌘V, bracketed paste), select all (⌘A).
- New tab (⌘T), close tab (⌘W), ⌘1–9 and ⌘⇧[ / ⌘⇧] to switch tabs.
- ⌘←/→ jump to the start/end of the line, ⌥←/→ move by word (unless "Option
  as Meta" is on), ⌘⌫ and ⌥⌫ delete to the line start / one word.
- Tabs can be renamed (double-click), reordered (drag) and middle-clicked
  shut. Each tab shows the running program's name and a busy, exited or
  restored dot.
- `exit` closes the tab (configurable). Otherwise press Enter to restart.
- App shortcuts: **Ctrl+`** shows the terminal and **Ctrl+⇧+`** opens a new
  one. Both can be changed in the plugin's settings. Global search has the
  commands "Terminal: Show Terminal" and "Terminal: New Terminal in Project".
- Limits: 16 terminals per project, 48 in total.

## Build, test, load

```bash
cd plugins/pi-terminal
npm install         # xterm.js, node-pty (prebuilt, N-API), esbuild
npm test            # builds, then runs unit + real-pty integration tests
```

The loadable plugin is `out/local.pi-terminal/`. In PI-Desktop open
**Plugins → ⋯ → Load development plugin** and pick that folder. To make a
package:

```bash
pnpm pi-plugin pack plugins/pi-terminal/out/local.pi-terminal   # from the repo root
```

## Design notes

- The panel bridge only carries request/response calls (there is no
  plugin→view push), so views **long-poll** `term.poll` with one cursor per
  terminal. A poll returns as soon as any watched terminal has output (bursts
  are coalesced for about 6 ms). A newer poll from the same view replaces the
  old one.
- Each terminal keeps a bounded output log (2 MB) for streaming, plus a
  **headless xterm mirror** for snapshots. A view that attaches late, or falls
  behind the log, gets an exact serialized screen instead of a byte replay
  that could start mid escape sequence.
- Views may only open shells in directories the host reports as projects (or
  your home folder).
- State lives in the plugin's private data folder: `terminals/terminals.json`
  plus `terminals/scrollback/<id>.ansi`, written atomically with mode 0600.
  Scrollback can contain whatever was printed, so pick "layout" or "off" if
  that should not be stored.
