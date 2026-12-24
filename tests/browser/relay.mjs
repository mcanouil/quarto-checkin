// Starts the relay on this machine for the browser tests, with the secret of the example file.
// It runs Vite in this process: `cf dev` starts its server in another process group, which Playwright cannot stop.
import { copyFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = fileURLToPath(new URL("../../relay", import.meta.url));
if (!existsSync(`${root}/.dev.vars`)) copyFileSync(`${root}/.dev.vars.example`, `${root}/.dev.vars`);

process.env.ALLOWED_ORIGINS = "http://localhost:4173";
process.env.REGION = "none";
// `cf` reads its configuration from the current folder.
process.chdir(root);
const server = await createServer({ root, server: { port: 8787, strictPort: true } });
await server.listen();
