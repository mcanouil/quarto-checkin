import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The paths start at the root of the repository, where `npm run test:relay` runs.
export default defineConfig({
  plugins: [
    cloudflareTest({
      config: "./relay/cloudflare.config.ts",
      miniflare: {
        bindings: {
          OWNER_SECRET: "a-test-secret-of-32-characters-x",
          ALLOWED_ORIGINS: "https://course.example, https://other.example/path/",
          // The local runtime has no storage regions.
          REGION: "none",
        },
      },
    }),
  ],
  test: {
    include: ["tests/relay/**/*.test.ts"],
  },
});
