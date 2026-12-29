import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";

function productionEnv(root: string): NodeJS.ProcessEnv {
  try {
    return parseEnv(readFileSync(join(root, ".env.production"), "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return {};
    throw error;
  }
}

export function runCloudflare(command: string | undefined, root: string) {
  if (command !== "deploy" && command !== "dry-run" && command !== "undeploy")
    throw new Error("Expected deploy, dry-run or undeploy");

  const file = productionEnv(root);
  const env = { ...process.env };
  // Never copy credentials or the origin from a self-hosted server to a Worker.
  delete env.ENCRYPTION_KEY;
  delete env.PASSKEY_ORIGIN;
  delete env.OTTER_WORKER_DOMAIN;
  const account = file.CLOUDFLARE_ACCOUNT_ID;
  if (account) {
    if (!/^[a-f0-9]{32}$/i.test(account))
      throw new Error("Invalid CLOUDFLARE_ACCOUNT_ID in .env.production");
    if (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_ACCOUNT_ID !== account)
      throw new Error("CLOUDFLARE_ACCOUNT_ID differs from .env.production");
    env.CLOUDFLARE_ACCOUNT_ID = account;
  }

  const args = [join(root, "node_modules/cf/bin/cf")];
  let key: string | undefined;
  if (command === "undeploy") {
    args.push("workers", "delete");
  } else {
    args.push("deploy", "--no-provision", "--mode", "production");
    if (command === "dry-run") args.push("--dry-run");
    if (file.COOKIE_SECURE && file.COOKIE_SECURE !== "true")
      throw new Error("Worker deployments require COOKIE_SECURE=true");
    if (file.OTTER_WORKER_DOMAIN)
      env.OTTER_WORKER_DOMAIN = file.OTTER_WORKER_DOMAIN;
    if (file.PASSKEY_ORIGIN) {
      const url = URL.parse(file.PASSKEY_ORIGIN);
      if (
        url?.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.search ||
        url.hash
      )
        throw new Error("PASSKEY_ORIGIN must be a public HTTPS origin");
      env.PASSKEY_ORIGIN = url.origin;
    }
    key = file.ENCRYPTION_KEY;
    if (key && !/^[a-f0-9]{64}$/i.test(key))
      throw new Error(
        "ENCRYPTION_KEY must contain exactly 64 hexadecimal characters (32 bytes)",
      );
  }

  using secrets = key
    ? mkdtempDisposableSync(join(tmpdir(), "otter-cf-"))
    : undefined;
  if (secrets) {
    const path = join(secrets.path, "secrets.json");
    writeFileSync(path, JSON.stringify({ ENCRYPTION_KEY: key }), {
      mode: 0o600,
      flag: "wx",
    });
    args.push("--secrets-file", path);
  }
  const result = spawnSync(process.execPath, args, {
    cwd: join(root, "apps/api"),
    env,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (import.meta.main) {
  if (process.argv.length !== 3)
    throw new Error("Expected one Cloudflare command");
  process.exitCode = runCloudflare(process.argv[2], process.cwd());
}
