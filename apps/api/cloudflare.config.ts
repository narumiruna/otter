import { bindings, defineConfig, exports } from "cf/config";

const worker = "otter";

function customDomain(value: string | undefined) {
  if (!value) return undefined;
  const domain = value.toLowerCase();
  const labels = domain.split(".");
  if (
    domain.length > 253 ||
    labels.length < 2 ||
    labels.some(
      (label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
    ) ||
    /^\d+$/.test(labels[labels.length - 1]) ||
    URL.parse(`https://${domain}`)?.hostname !== domain
  )
    throw new Error("OTTER_WORKER_DOMAIN must be a single DNS hostname");
  return domain;
}

export default defineConfig(({ mode, isPreview }) => {
  const production = mode === "production" && !isPreview;
  const domain = production
    ? customDomain(process.env.OTTER_WORKER_DOMAIN)
    : undefined;
  const configured =
    mode === "production" ? process.env.PASSKEY_ORIGIN : undefined;
  const origin = domain ? `https://${domain}` : configured;
  if (domain && configured && configured !== origin)
    throw new Error("PASSKEY_ORIGIN must match OTTER_WORKER_DOMAIN");

  return {
    worker: {
      name: worker,
      entrypoint: "worker/index.ts",
      compatibilityDate: "2026-11-01",
      compatibilityFlags: ["nodejs_compat"],
      domains: domain ? [domain] : undefined,
      workersDev: domain ? false : undefined,
      previewUrls: domain ? false : undefined,
      assets: {
        notFoundHandling: "single-page-application",
        runWorkerFirst: ["/api", "/api/*", "/mcp"],
      },
      env: {
        COOKIE_SECURE: bindings.text("true"),
        PASSKEY_ORIGIN: origin ? bindings.text(origin) : undefined,
        CF_VERSION_METADATA: domain ? bindings.versionMetadata() : undefined,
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
  };
});
