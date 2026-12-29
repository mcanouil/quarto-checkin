import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "tests/themes",
  fullyParallel: true,
  // The trainer page has many controls, and each is measured in four states.
  timeout: 120_000,
  globalTeardown: "./tests/themes/sheet.mjs",
  use: { baseURL: "http://localhost:4173" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: "node tests/themes/sites.mjs",
      url: "http://localhost:4173/cosmo/index.html",
      timeout: 600_000,
      reuseExistingServer: false,
    },
    {
      command: "node tests/browser/relay.mjs",
      url: "http://localhost:8787/v1/info",
      timeout: 120_000,
      reuseExistingServer: false,
      gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
    },
  ],
});
