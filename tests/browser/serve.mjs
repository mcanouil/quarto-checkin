// Renders the test website once, with the extension of this checkout, and serves it.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "./static.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const output = fileURLToPath(new URL("../../node_modules/.cache/checkin/browser-site", import.meta.url));
const work = join(output, "site");
// The port is taken first, so that a second run stops here and leaves the folder of the first one.
// No request is answered before the site is ready, because the code below is synchronous.
await once(serve((path) => join(work, "_site", path)), "listening").catch((error) => {
  if (error.code !== "EADDRINUSE") throw error;
  throw new Error("Port 4173 is in use by another test run, in this worktree or another one. Run the tests again when it ends.");
});
// Each run empties the folder and renders into it again.
rmSync(output, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
cpSync(join(root, "tests/browser/site"), work, { recursive: true });
cpSync(join(root, "_extensions"), join(work, "_extensions"), { recursive: true });
// The demonstration of the documentation website is tested as it is published.
for (const file of ["try-trainer.qmd", "assets/trainer-demo.js"]) cpSync(join(root, "docs", file), join(work, file));
execFileSync("quarto", ["render", work], { stdio: "inherit" });

// The example is a single document, so it is rendered outside the project.
const single = join(output, "single");
mkdirSync(single);
cpSync(join(root, "_extensions"), join(single, "_extensions"), { recursive: true });
cpSync(join(root, "example.qmd"), join(single, "example.qmd"));
execFileSync("quarto", ["render", "example.qmd"], { cwd: single, stdio: "inherit" });
// The same document as one file. It has its own source, because Quarto removes the folder of an embedded document.
cpSync(join(root, "example.qmd"), join(single, "embedded.qmd"));
execFileSync("quarto", ["render", "embedded.qmd", "--metadata", "embed-resources:true"], { cwd: single, stdio: "inherit" });
for (const file of ["example.html", "example_files", "embedded.html"]) {
  cpSync(join(single, file), join(work, "_site/single", file), { recursive: true });
}
