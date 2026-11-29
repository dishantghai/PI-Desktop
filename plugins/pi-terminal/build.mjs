// Builds the loadable plugin directory out/local.pi-terminal/:
//   manifest.json, README.md
//   main.js                 plugin process entry (bundled, CommonJS)
//   views/assets/*          view bundle + styles
//   vendor/node-pty/        node-pty runtime (lib + N-API prebuilds; ABI-stable across Node/Electron)
// PI-Desktop does not install dependencies when it loads a plugin and `pi-plugin pack`
// excludes node_modules, so everything the plugin needs at runtime lands here.
import { build } from "esbuild";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const nm = join(root, "node_modules");
// The loadable plugin is assembled here, separate from sources and tests,
// because `pi-plugin pack` packages a whole directory.
const out = join(root, "out", "local.pi-terminal");
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "views"), { recursive: true });
cpSync(join(root, "manifest.json"), join(out, "manifest.json"));
cpSync(join(root, "README.md"), join(out, "README.md"));
cpSync(join(root, "src/view/index.html"), join(out, "views/index.html"));

await build({
  entryPoints: [join(root, "src/main/index.js")],
  outfile: join(out, "main.js"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  legalComments: "eof",
  logLevel: "warning",
});

const assets = join(out, "views/assets");
mkdirSync(assets, { recursive: true });
await build({
  entryPoints: [join(root, "src/view/app.js")],
  outfile: join(assets, "app.js"),
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "chrome130",
  minify: true,
  legalComments: "eof",
  logLevel: "warning",
});
cpSync(join(nm, "@xterm/xterm/css/xterm.css"), join(assets, "xterm.css"));
cpSync(join(root, "src/view/view.css"), join(assets, "view.css"));

// node-pty: only what runs (no sources, tests, or maps), macOS + Linux prebuilds present in the package.
const ptySrc = join(nm, "node-pty");
const ptyDst = join(out, "vendor/node-pty");
rmSync(ptyDst, { recursive: true, force: true });
mkdirSync(join(ptyDst, "lib"), { recursive: true });
cpSync(join(ptySrc, "package.json"), join(ptyDst, "package.json"));
cpSync(join(ptySrc, "LICENSE"), join(ptyDst, "LICENSE"));
cpSync(join(ptySrc, "lib"), join(ptyDst, "lib"), {
  recursive: true,
  filter: (src) => statSync(src).isDirectory() || (src.endsWith(".js") && !src.endsWith(".test.js")),
});
let prebuilds = 0;
for (const name of readdirSync(join(ptySrc, "prebuilds"))) {
  if (!/^(darwin|linux)-/.test(name)) continue;
  const dst = join(ptyDst, "prebuilds", name);
  cpSync(join(ptySrc, "prebuilds", name), dst, { recursive: true });
  const helper = join(dst, "spawn-helper");
  if (existsSync(helper)) chmodSync(helper, 0o755);
  prebuilds++;
}
if (!prebuilds) throw new Error("node-pty has no macOS/Linux prebuilds; rebuild it with `npx node-gyp rebuild` in node_modules/node-pty");

console.log(`built: ${out}`);
