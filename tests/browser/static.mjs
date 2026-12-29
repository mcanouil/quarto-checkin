// Serves a rendered website to the browser tests.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";

const types = {
  ".css": "text/css",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".json": "application/json",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

/** Serves the files that `locate` gives for the path of each request, on the port that the relay allows. */
export function serve(locate) {
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    // Browsers ask for an icon that the site does not have.
    if (pathname === "/favicon.ico") return response.writeHead(204).end();
    const path = normalize(decodeURIComponent(pathname));
    const file = locate(path.endsWith("/") ? `${path}index.html` : path);
    try {
      const body = await readFile(file);
      response.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  return server.listen(4173, "localhost");
}
