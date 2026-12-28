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
    // The address of a request holds IDs, so the relay keeps no log.
    observability: { enabled: false },
    env: {
      SESSIONS: bindings.durableObject({ worker: name, exportName: "Session" }),
      OWNER_SECRET: bindings.secret(),
      ALLOWED_ORIGINS: bindings.text(process.env.ALLOWED_ORIGINS ?? ""),
      REGION: bindings.text(process.env.REGION ?? "eu"),
    },
    exports: {
      Session: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
