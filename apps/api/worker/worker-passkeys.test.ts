import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { startLocalWorker } from "./local.js";

test.each([undefined, "https://otter.narumi.dev"])(
  "Worker passkeys use the request URL unless PASSKEY_ORIGIN is set (%s)",
  async (passkeyOrigin) => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), "otter-origin-"),
    );
    const worker = await startLocalWorker({
      directory: directory.path,
      entry: new URL("./index.ts", import.meta.url),
      passkeyOrigin,
      deploymentTag: passkeyOrigin ? "otter-123-1" : "other-tag",
    });
    const headers = {
      "Content-Type": "application/json",
      "X-Forwarded-Host": "proxy.example.org",
      "X-Forwarded-Proto": "http",
    };
    try {
      const origin = passkeyOrigin ?? "https://otter.example.org:8443";
      const config = await worker.dispatchFetch(`${origin}/api/config`);
      expect(config.headers.get("X-Otter-Deployment")).toBe(
        passkeyOrigin ? "otter-123-1" : null,
      );
      expect(await config.json()).toMatchObject({ devLoginCredentials: null });

      const mcp = (requestOrigin: string) =>
        worker.dispatchFetch("https://otter.example.org:8443/mcp", {
          headers: { ...headers, Origin: requestOrigin },
        });
      expect((await mcp(origin)).status).toBe(401);
      expect((await mcp("https://unrelated.example.org")).status).toBe(403);
      if (passkeyOrigin)
        expect((await mcp("https://otter.example.org:8443")).status).toBe(403);

      const signup = await worker.dispatchFetch(
        "https://otter.example.org:8443/api/auth/passkey/register/options",
        {
          method: "POST",
          headers,
          body: JSON.stringify({ username: "alice" }),
        },
      );
      expect(signup.status).toBe(200);
      expect(await signup.json()).toMatchObject({
        options: {
          rp: { id: passkeyOrigin ? "otter.narumi.dev" : "otter.example.org" },
        },
      });

      const login = await worker.dispatchFetch(
        "https://otter.example.workers.dev/api/auth/passkey/options",
        { method: "POST", headers, body: "{}" },
      );
      expect(login.status).toBe(200);
      expect(await login.json()).toMatchObject({
        options: {
          rpId: passkeyOrigin
            ? "otter.narumi.dev"
            : "otter.example.workers.dev",
        },
      });
    } finally {
      await worker.dispose();
    }
  },
);
