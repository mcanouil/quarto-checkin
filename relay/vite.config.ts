import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// The browser tests give a folder in memory. Without one, the state stays in `.cloudflare/state`.
const path = process.env.STATE_FOLDER;

export default defineConfig({ plugins: [cloudflare({ persistState: path ? { path } : true })] });
