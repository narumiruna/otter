// Only Playwright uses this entry point. Never load development data in Wrangler.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLocalWorker } from "./local.js";

const directory = await mkdtemp(join(tmpdir(), "otter-worker-e2e-"));
try {
  const worker = await startLocalWorker({
    directory,
    e2e: true,
    port: Number(process.env.PORT ?? 18464),
  });
  try {
    console.log(`Worker E2E server ready at ${await worker.ready}`);
    await new Promise<void>((stop) => {
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
  } finally {
    await worker.dispose();
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
