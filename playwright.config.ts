import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "tests/browser",
  forbidOnly: !!process.env.CI,
  use: { baseURL: "http://localhost:4173" },
  // The three browsers store keys differently.
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
  webServer: [
    {
      command: "node tests/browser/serve.mjs",
      url: "http://localhost:4173/",
      timeout: 120_000,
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
