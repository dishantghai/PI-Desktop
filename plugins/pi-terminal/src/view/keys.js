/**
 * macOS terminal key conventions (Terminal.app / iTerm2), as a pure function so
 * it can be unit-tested without a DOM.
 *
 * Returns null when xterm should handle the key itself, or an action:
 *   { kind: "send", data }   bytes for the shell
 *   { kind: "copy" | "paste" | "clear" | "find" | "new" | "close" | "selectAll" | "none" }
 *   { kind: "tab", index }   { kind: "cycle", delta }
 * "none" swallows a ⌘-combination so it never reaches the shell as text.
 *
 * @param {{ key: string, code?: string, metaKey: boolean, ctrlKey: boolean, altKey: boolean, shiftKey: boolean }} e
 * @param {{ hasSelection: boolean, optionIsMeta: boolean }} ctx
 */
export function keyAction(e, ctx) {
  const key = e.key;
  if (e.ctrlKey && !e.metaKey && !e.altKey && key === "Tab") return { kind: "cycle", delta: e.shiftKey ? -1 : 1 };

  if (e.metaKey && !e.ctrlKey) {
    if (e.shiftKey && (e.code === "BracketLeft" || key === "{")) return { kind: "cycle", delta: -1 };
    if (e.shiftKey && (e.code === "BracketRight" || key === "}")) return { kind: "cycle", delta: 1 };
    switch (key.length === 1 ? key.toLowerCase() : key) {
      case "c":
        return ctx.hasSelection ? { kind: "copy" } : { kind: "none" };
      case "v":
        return { kind: "paste" };
      case "k":
        return { kind: "clear" };
      case "f":
        return { kind: "find" };
      case "t":
        return { kind: "new" };
      case "w":
        return { kind: "close" };
      case "a":
        return { kind: "selectAll" };
      case "ArrowLeft":
        return { kind: "send", data: "\x01" }; // beginning of line
      case "ArrowRight":
        return { kind: "send", data: "\x05" }; // end of line
      case "Backspace":
        return { kind: "send", data: "\x15" }; // delete to line start
      default:
        if (/^[1-9]$/.test(key)) return { kind: "tab", index: Number(key) - 1 };
        return { kind: "none" };
    }
  }

  if (e.altKey && !e.metaKey && !e.ctrlKey && !ctx.optionIsMeta) {
    if (key === "ArrowLeft") return { kind: "send", data: "\x1bb" }; // word left
    if (key === "ArrowRight") return { kind: "send", data: "\x1bf" }; // word right
    if (key === "Backspace") return { kind: "send", data: "\x17" }; // delete word
  }
  return null;
}
