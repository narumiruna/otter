import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { startLocalWorker } from "./local.js";

test.each([undefined, "https://fixed.example.org"])(
  "Worker passkeys use the request URL unless PASSKEY_ORIGIN is set (%s)",
  async (passkeyOrigin) => {
    await using directory = await mkdtempDisposable(
      join(tmpdir(), "otter-origin-"),
    );
    const worker = await startLocalWorker({
      directory: directory.path,
      entry: new URL("./index.ts", import.meta.url),
      passkeyOrigin,
    });
    const headers = {
      "Content-Type": "application/json",
      "X-Forwarded-Host": "proxy.example.org",
      "X-Forwarded-Proto": "http",
    };
    try {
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
          rp: { id: passkeyOrigin ? "fixed.example.org" : "otter.example.org" },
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
            ? "fixed.example.org"
            : "otter.example.workers.dev",
        },
      });
    } finally {
      await worker.dispose();
    }
  },
);
