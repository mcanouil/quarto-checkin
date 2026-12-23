// Builds the browser code. The results are committed, so users need no build tools.
import { build } from "esbuild";

await build({
  entryPoints: { checkin: "src/browser/main.ts" },
  outdir: "_extensions/checkin",
  bundle: true,
  format: "iife",
  target: "es2022",
  minify: true,
  charset: "utf8",
  logLevel: "warning",
});
