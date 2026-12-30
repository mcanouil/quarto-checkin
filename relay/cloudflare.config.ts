import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index" with { type: "cf-worker" };

const name = "checkin-relay";

export default defineConfig({
  worker: {
    name,
    entrypoint,
    // From 2026-02-24, `deleteAll()` also deletes the alarm.
    compatibilityDate: "2026-12-01",
    workersDev: true,
    previewUrls: false,
    observability: { enabled: false },
    env: {
      SESSIONS: bindings.durableObject({ worker: name, exportName: "Session" }),
      OWNER_SECRET: bindings.secret(),
      START_LIMIT: bindings.rateLimit({ namespace: "1001", simple: { limit: Number(process.env.TEST_START_LIMIT ?? 10), period: 60 } }),
      ALLOWED_ORIGINS: bindings.text(process.env.ALLOWED_ORIGINS ?? ""),
      REGION: bindings.text(process.env.REGION ?? "eu"),
    },
    exports: {
      Session: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
