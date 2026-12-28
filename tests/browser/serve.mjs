// Renders the test website once, with the extension of this checkout, and serves it.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "./static.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "checkin-site-"));
cpSync(join(root, "tests/browser/site"), work, { recursive: true });
cpSync(join(root, "_extensions"), join(work, "_extensions"), { recursive: true });
// The demonstration of the documentation website is tested as it is published.
for (const file of ["try-trainer.qmd", "assets/trainer-demo.js"]) cpSync(join(root, "docs", file), join(work, file));
execFileSync("quarto", ["render", work], { stdio: "inherit" });

serve((path) => join(work, "_site", path));

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    rmSync(work, { recursive: true, force: true });
    process.exit(0);
  });
}
