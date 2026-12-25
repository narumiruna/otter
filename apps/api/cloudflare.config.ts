import { bindings, defineConfig, exports } from "cf/config";

const worker = "otter";

export default defineConfig(({ mode }) => ({
  worker: {
    name: worker,
    entrypoint: "worker/index.ts",
    compatibilityDate: "2026-11-01",
    compatibilityFlags: ["nodejs_compat"],
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api", "/api/*", "/mcp"],
    },
    env: {
      COOKIE_SECURE: bindings.text("true"),
      PASSKEY_ORIGIN:
        mode === "production" && process.env.PASSKEY_ORIGIN
          ? bindings.text(process.env.PASSKEY_ORIGIN)
          : undefined,
      ASSETS: bindings.assets(),
      RECEIPTS: bindings.r2({ name: "otter" }),
      ACCOUNTS: bindings.durableObject({
        worker,
        exportName: "AccountRegistry",
      }),
      TRIPS: bindings.durableObject({ worker, exportName: "TripLedger" }),
    },
    exports: {
      AccountRegistry: exports.durableObject({ storage: "sqlite" }),
      TripLedger: exports.durableObject({ storage: "sqlite" }),
    },
  },
}));
