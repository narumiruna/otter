import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve as serveNode } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { serveStatic } from "@hono/node-server/serve-static";
import { type CreateAppOptions, createApi } from "./app.js";
import type { Database } from "./database.js";
import { openNodeDatabase } from "./node-database.js";
import {
  developmentAdminCredentials,
  ensureDevelopmentAdmin,
  ensureDevelopmentFixtures,
} from "./server-dev.js";
import { isProduction } from "./server-support.js";

export type { CreateAppOptions } from "./app.js";
export function createApp(db: Database, options: CreateAppOptions = {}) {
  return createApi(db, {
    ...options,
    remoteAddress(context) {
      try {
        return getConnInfo(context).remote.address;
      } catch {
        return undefined;
      }
    },
  });
}
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function webAssetsRoot(
  environment: NodeJS.ProcessEnv = process.env,
  moduleDirectory = __dirname,
): string {
  return environment.OTTER_WEB_ROOT
    ? path.resolve(environment.OTTER_WEB_ROOT)
    : path.resolve(moduleDirectory, "../../web/dist");
}

async function start() {
  const pool = await openNodeDatabase();
  console.log("Storage:", pool.dialect ?? "postgresql");
  const credentials = developmentAdminCredentials(process.env);
  if (credentials) {
    const userId = await ensureDevelopmentAdmin(pool, credentials);
    await ensureDevelopmentFixtures(pool, userId);
    console.log(`Development fixtures ready for: ${credentials.username}`);
  }
  const app = createApp(pool, { devLoginCredentials: credentials });

  const port = Number(process.env.PORT ?? (isProduction ? 17463 : 17464));
  if (isProduction) {
    const clientDir = webAssetsRoot();
    app.use("*", serveStatic({ root: clientDir }));
    app.get("*", serveStatic({ path: "index.html", root: clientDir }));
  }
  serveNode({ fetch: app.fetch, hostname: "0.0.0.0", port }, () =>
    console.log(`otter listening on http://0.0.0.0:${port}`),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  void start();
}
