import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare, Response } from "miniflare";

const assets = fileURLToPath(new URL("../../web/dist", import.meta.url));

export async function startLocalWorker({
  directory,
  deploymentTag,
  e2e = false,
  passkeyOrigin,
  port,
  entry = new URL(e2e ? "./e2e-entry.ts" : "./test-entry.ts", import.meta.url),
}: {
  directory: string;
  deploymentTag?: string;
  e2e?: boolean;
  passkeyOrigin?: string;
  port?: number;
  entry?: string | URL;
}): Promise<Miniflare> {
  const { outputFiles } = await build({
    entryPoints: [typeof entry === "string" ? entry : fileURLToPath(entry)],
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
    target: "es2023",
    conditions: ["workerd"],
    external: ["cloudflare:*", "node:*"],
    loader: { ".sql": "text" },
    define: {
      "process.env.NODE_ENV": JSON.stringify(e2e ? "development" : "test"),
    },
  });

  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      host: "127.0.0.1",
      port,
      cf: false,
      resourcePersistencePath: directory,
      workers: [
        {
          name: "otter",
          compatibilityDate: "2026-11-01",
          compatibilityFlags: ["nodejs_compat"],
          modules: [
            {
              type: "ESModule",
              path: "worker.mjs",
              contents: outputFiles[0].text,
            },
          ],
          bindings: {
            COOKIE_SECURE: "false",
            ...(deploymentTag && {
              CF_VERSION_METADATA: { tag: deploymentTag },
            }),
            ...(passkeyOrigin && { PASSKEY_ORIGIN: passkeyOrigin }),
            ...(e2e && {
              NODE_ENV: "development",
              DEV_ADMIN_PASSWORD: "admin1234",
              PASSWORD_AUTH_TRUST_PROXY: "true",
            }),
          },
          assets: {
            directory: assets,
            binding: "ASSETS",
            run_worker_first: ["/api", "/api/*", "/mcp"],
            routerConfig: { has_user_worker: true },
            assetConfig: { not_found_handling: "single-page-application" },
          },
          durableObjects: {
            ACCOUNTS: { className: "AccountRegistry", useSQLite: true },
            TRIPS: { className: "TripLedger", useSQLite: true },
          },
          r2Buckets: { RECEIPTS: "otter" },
          outboundService: () =>
            new Response("External requests disabled", { status: 502 }),
        },
      ],
    }),
  );
  try {
    await miniflare.ready;
    return miniflare;
  } catch (error) {
    await miniflare.dispose();
    throw error;
  }
}
