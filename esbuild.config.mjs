import { cpSync, mkdirSync } from "node:fs";
import esbuild from "esbuild";

const watch = process.argv.includes("--watch");
mkdirSync("dist", { recursive: true });
cpSync("manifest.json", "dist/manifest.json");

const context = await esbuild.context({
  entryPoints: ["src/main.ts"],
  outfile: "dist/main.js",
  bundle: true,
  format: "cjs",
  target: "es2022",
  external: ["obsidian", "electron"],
  minify: !watch,
  sourcemap: watch ? "inline" : false,
  logLevel: "info",
});
if (watch) await context.watch();
else {
  await context.rebuild();
  await context.dispose();
}
