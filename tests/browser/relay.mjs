// Starts the relay on this machine for the browser tests, with the secret of the example file.
// It runs Vite in this process: `cf dev` starts its server in another process group, which Playwright cannot stop.
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = fileURLToPath(new URL("../../relay", import.meta.url));
if (!existsSync(`${root}/.dev.vars`)) copyFileSync(`${root}/.dev.vars.example`, `${root}/.dev.vars`);

process.env.ALLOWED_ORIGINS = "http://localhost:4173";
process.env.REGION = "none";
// Every test comes from one address, and together they start more sessions than one trainer does.
process.env.TEST_START_LIMIT = "1000";
// workerd waits for the disk several times in each request, on one thread, so a slow disk stops every test.
// On Linux, /dev/shm is in memory.
const state = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "checkin-relay-"));
process.env.STATE_FOLDER = state;
process.on("exit", () => rmSync(state, { recursive: true, force: true }));
// `cf` reads its configuration from the current folder.
process.chdir(root);
const server = await createServer({ root, server: { port: 8787, strictPort: true } });
await server.listen();
