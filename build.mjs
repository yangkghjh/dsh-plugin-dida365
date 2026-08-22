/**
 * dsh-plugin-dida365 build script.
 *  - bundles src/client-main.js -> lib/client.js (ModuleLoader wrapper, react external)
 *  - bundles src/server.js -> lib/index.js (node ESM, node: builtins external only —
 *    fully self-contained so resolution never depends on profile paths)
 */
import { build } from "esbuild";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

mkdirSync(new URL("./lib", import.meta.url), { recursive: true });

/* ---- client bundle ---- */
const clientEntry = fileURLToPath(new URL("./src/client-main.js", import.meta.url));
const clientResult = await build({
	entryPoints: [clientEntry],
	bundle: true,
	format: "cjs",
	platform: "browser",
	target: ["es2020"],
	write: false,
	minify: true,
	legalComments: "none",
	logLevel: "warning",
	external: ["react"],
});
const finalJs = [
	"/**",
	" * dsh-plugin-dida365 - client bundle. Built by build.mjs from src/client-main.js. Do not edit by hand.",
	" */",
	"window.__ModuleLoader__.load({",
	"  id: 'dsh-plugin-dida365',",
	"  factory: (require) => {",
	"    var module = { exports: {} };",
	"    var exports = module.exports;",
	clientResult.outputFiles[0].text,
	"    return module.exports;",
	"  },",
	"});",
].join("\n");
writeFileSync(new URL("./lib/client.js", import.meta.url), finalJs);
console.log("client.js:", finalJs.length, "bytes");

/* ---- server bundle ---- */
const serverEntry = fileURLToPath(new URL("./src/server.js", import.meta.url));
const serverResult = await build({
	entryPoints: [serverEntry],
	bundle: true,
	format: "esm",
	platform: "node",
	target: ["node20"],
	write: false,
	minify: true,
	legalComments: "none",
	logLevel: "warning",
	external: ["node:*"],
});
const serverJs = [
	"/**",
	" * dsh-plugin-dida365 - host half bundle. Built by build.mjs from src/server.js. Do not edit by hand.",
	" */",
	serverResult.outputFiles[0].text,
].join("\n");
writeFileSync(new URL("./lib/index.js", import.meta.url), serverJs);
console.log("index.js:", serverJs.length, "bytes; written:", existsSync(new URL("./lib/index.js", import.meta.url)));