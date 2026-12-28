// Renders the test website once, with the extension of this checkout, and serves it.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "checkin-site-"));
cpSync(join(root, "tests/browser/site"), work, { recursive: true });
cpSync(join(root, "_extensions"), join(work, "_extensions"), { recursive: true });
execFileSync("quarto", ["render", work], { stdio: "inherit" });

const site = join(work, "_site");
const types = {
  ".css": "text/css",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".json": "application/json",
  ".woff": "font/woff",
};

const server = createServer(async (request, response) => {
  const { pathname } = new URL(request.url ?? "/", "http://localhost");
  // Browsers ask for an icon that the site does not have.
  if (pathname === "/favicon.ico") return response.writeHead(204).end();
  const path = normalize(decodeURIComponent(pathname));
  const file = join(site, path.endsWith("/") ? `${path}index.html` : path);
  try {
    const body = await readFile(file);
    response.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(body);
  } catch {
    response.writeHead(404).end();
  }
});
server.listen(4173, "localhost");

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    rmSync(work, { recursive: true, force: true });
    process.exit(0);
  });
}
