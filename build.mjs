// Builds the browser code. The results are committed, so users need no build tools.
import { build } from "esbuild";

await build({
  entryPoints: [
    { in: "src/browser/head.ts", out: "checkin-head" },
    { in: "src/browser/main.ts", out: "checkin" },
    { in: "src/browser/ui/trainer-page.ts", out: "checkin-trainer" },
    { in: "src/browser/checkin.css", out: "checkin" },
  ],
  outdir: "_extensions/checkin",
  bundle: true,
  format: "iife",
  target: "es2022",
  minify: true,
  charset: "utf8",
  logLevel: "warning",
});
