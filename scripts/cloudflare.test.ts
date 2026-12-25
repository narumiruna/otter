import type { SpawnSyncOptions } from "node:child_process";
import {
  existsSync,
  mkdtempDisposableSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { runCloudflare } from "./cloudflare.js";

const cf = vi.hoisted(() =>
  vi.fn<
    (
      bin: string,
      args: string[],
      options: SpawnSyncOptions,
    ) => { status: number }
  >(),
);
vi.mock("node:child_process", () => ({ spawnSync: cf }));

const account = "ab".repeat(16);
const key = "Ab12".repeat(16);

function fixture(contents?: string) {
  const directory = mkdtempDisposableSync(join(tmpdir(), "otter-deploy-"));
  if (contents !== undefined)
    writeFileSync(join(directory.path, ".env.production"), contents);
  return directory;
}

beforeEach(() => {
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", undefined);
  vi.stubEnv("ENCRYPTION_KEY", "self-hosted");
  vi.stubEnv("PASSKEY_ORIGIN", "http://localhost:17463");
  cf.mockReset().mockReturnValue({ status: 0 });
});
afterEach(() => vi.unstubAllEnvs());

test.each(["deploy", "dry-run"])(
  "%s separates Worker variables, secrets and CLI settings",
  (command) => {
    using root = fixture(
      [
        `CLOUDFLARE_ACCOUNT_ID=${account}`,
        'PASSKEY_ORIGIN="https://otter.example.org:8443/" # WebAuthn',
        `ENCRYPTION_KEY=${key}`,
        "COOKIE_SECURE=true",
        "OTHER_SETTING=do-not-forward",
      ].join("\n"),
    );
    let secretFile = "";
    cf.mockImplementationOnce((_bin, args, { cwd, env }) => {
      expect(cwd).toBe(join(root.path, "apps/api"));
      expect(args.slice(1, 5)).toEqual([
        "deploy",
        "--no-provision",
        "--mode",
        "production",
      ]);
      expect(args.includes("--dry-run")).toBe(command === "dry-run");
      expect(args.join(" ")).not.toContain(key);
      expect(env?.CLOUDFLARE_ACCOUNT_ID).toBe(account);
      expect(env?.PASSKEY_ORIGIN).toBe("https://otter.example.org:8443");
      expect(env?.ENCRYPTION_KEY).toBeUndefined();
      expect(env?.OTHER_SETTING).toBeUndefined();
      secretFile = args[args.indexOf("--secrets-file") + 1];
      expect(statSync(secretFile).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(secretFile, "utf8"))).toEqual({
        ENCRYPTION_KEY: key,
      });
      return { status: 1 };
    });
    expect(runCloudflare(command, root.path)).toBe(1);
    expect(existsSync(secretFile)).toBe(false);
  },
);

test.each([undefined, "ENCRYPTION_KEY=\nPASSKEY_ORIGIN="])(
  "missing or blank settings never upload self-hosted values (%s)",
  (contents) => {
    using root = fixture(contents);
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", account);
    expect(runCloudflare("deploy", root.path)).toBe(0);
    const [, args, { env }] = cf.mock.calls[0];
    expect(args).not.toContain("--secrets-file");
    expect(env?.ENCRYPTION_KEY).toBeUndefined();
    expect(env?.PASSKEY_ORIGIN).toBeUndefined();
    expect(env?.CLOUDFLARE_ACCOUNT_ID).toBe(account);
  },
);

test("undeploy selects the same account without passing Worker values", () => {
  using root = fixture(
    `CLOUDFLARE_ACCOUNT_ID=${account}\nENCRYPTION_KEY=${key}\nPASSKEY_ORIGIN=https://example.org`,
  );
  expect(runCloudflare("undeploy", root.path)).toBe(0);
  const [, args, { env }] = cf.mock.calls[0];
  expect(args.slice(1)).toEqual(["workers", "delete"]);
  expect(env?.CLOUDFLARE_ACCOUNT_ID).toBe(account);
  expect(env?.ENCRYPTION_KEY).toBeUndefined();
  expect(env?.PASSKEY_ORIGIN).toBeUndefined();
});

test.each(["deploy", "dry-run", "undeploy"])(
  "%s stops on conflicting account IDs",
  (command) => {
    using root = fixture(`CLOUDFLARE_ACCOUNT_ID=${account}`);
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "cd".repeat(16));
    expect(() => runCloudflare(command, root.path)).toThrow(
      "CLOUDFLARE_ACCOUNT_ID differs",
    );
    expect(cf).not.toHaveBeenCalled();
  },
);

test.each([
  "PASSKEY_ORIGIN=http://example.org",
  "PASSKEY_ORIGIN=https://example.org/path",
  "PASSKEY_ORIGIN=https://user@example.org",
  "CLOUDFLARE_ACCOUNT_ID=invalid",
  "COOKIE_SECURE=false",
  "ENCRYPTION_KEY=invalid",
])("rejects %s before running cf", (setting) => {
  using root = fixture(setting);
  expect(() => runCloudflare("deploy", root.path)).toThrow(
    setting.split("=")[0],
  );
  expect(cf).not.toHaveBeenCalled();
});
