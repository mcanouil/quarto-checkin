// Renders one small website for each theme, with the extension of this checkout, and serves them all.
import { execFile } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { serve } from "../browser/static.mjs";
import { sites } from "./list.mjs";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../..", import.meta.url));
const work = fileURLToPath(new URL("_sites", import.meta.url));

function configuration({ theme, navigation }) {
  const links = `[index.qmd, trainer.qmd]`;
  return `project:
  type: website
website:
  title: Course
${navigation === "sidebar" ? `  navbar: false\n  sidebar:\n    contents: ${links}` : `  navbar:\n    left: ${links}`}
filters:
  - checkin
extensions:
  checkin:
    relay: http://localhost:8787
    privacy:
      controller: Example Training
      contact: privacy@example.org
      legal-basis: consent
${theme ? `format:\n  html:\n    theme: ${theme}` : `brand: _brand.yml\nformat:\n  atelier-html:\n    respect-user-color-scheme: true`}
`;
}

async function render(site) {
  const folder = join(work, site.name);
  mkdirSync(folder, { recursive: true });
  cpSync(join(root, "_extensions"), join(folder, "_extensions"), { recursive: true });
  if (site.preset) {
    const atelier = "_extensions/mcanouil/atelier";
    cpSync(join(root, "docs", atelier), join(folder, atelier), { recursive: true });
    writeFileSync(join(folder, "_brand.yml"), `defaults:\n  bootstrap:\n    defaults:\n      atelier-preset: ${site.preset}\n`);
  }
  writeFileSync(join(folder, "_quarto.yml"), configuration(site));
  const text = "## A part of the course\n\nSome text, a [link](trainer.qmd) and a task.\n";
  writeFileSync(join(folder, "index.qmd"), `---\ntitle: ${site.name}\n---\n\n${text}`);
  writeFileSync(join(folder, "trainer.qmd"), "---\ntitle: Trainer\n---\n\n::: {.checkin-trainer}\n:::\n");
  await run("quarto", ["render", folder]).catch((error) => {
    throw new Error(`Quarto did not render the site "${site.name}":\n${error.stderr}`);
  });
}

rmSync(work, { recursive: true, force: true });
const queue = [...sites];
await Promise.all(
  Array.from({ length: 5 }, async () => {
    for (let site = queue.shift(); site; site = queue.shift()) await render(site);
  }),
);
serve((path) => {
  const [, name, ...rest] = path.split("/");
  return join(work, name ?? "", "_site", ...rest);
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(0));
