// After npm run build: node --import tsx scripts/smoke-cli.ts sqlite|worker|postgres
// PostgreSQL uses the local postgres:17-alpine image. Never use a configured database.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempDisposable, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { createAdaptorServer } from "@hono/node-server";
import { parseVersionedTripPayload } from "@narumitw/otter-contracts";
import { runMigrations } from "../apps/api/scripts/migrate.js";
import { fixtureRate } from "../apps/api/src/fixture-rate.js";
import { openNodeDatabase } from "../apps/api/src/node-database.js";
import { createApp } from "../apps/api/src/server.js";

async function smoke(origin: string, home: string) {
  assert.equal(new URL(origin).hostname, "127.0.0.1");
  const profile = join(home, "credentials.json");
  async function browser(
    method: string,
    path: string,
    body: object | undefined,
    status: number,
    cookie?: string,
  ) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        ...(cookie && { cookie }),
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, status, `${method} ${path}`);
    return response;
  }
  const registration = await browser(
    "POST",
    "/api/auth/register",
    {
      username: "cli-smoke",
      password: randomUUID(),
    },
    201,
  );
  const cookie = registration.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  const account: unknown = await registration.json();

  // Use only the disposable profile, not credentials from the invoking shell.
  async function cli(
    args: string[],
    options: { token?: string; error?: { code: string; status?: number } } = {},
  ): Promise<unknown> {
    using child = spawn(
      process.execPath,
      ["packages/cli/dist/otter.cjs", ...args],
      {
        env: {
          HOME: home,
          OTTER_CONFIG_PATH: profile,
          OTTER_URL: origin,
          OTTER_TOKEN: options.token,
        },
        timeout: 20000,
      },
    );
    const closed = once(child, "close");
    const output = text(child.stdout);
    const errors: string[] = [];
    for await (const line of createInterface({ input: child.stderr })) {
      const code = line.match(/^\s*Code: (\S+)$/);
      if (code) {
        await browser(
          "POST",
          "/api/auth/device/approve",
          { userCode: code[1] },
          200,
          cookie,
        );
      } else {
        errors.push(line);
      }
    }
    const [status] = await closed;
    const stderr = errors.join("\n");
    assert.equal(
      status,
      options.error ? 1 : 0,
      `${args[0]} ${args[1]}: ${stderr}`,
    );
    if (options.error) {
      assert.partialDeepStrictEqual(JSON.parse(stderr), {
        error: options.error,
      });
      return;
    }
    return JSON.parse(await output);
  }

  assert.partialDeepStrictEqual(await cli(["auth", "login", "--no-open"]), {
    authenticated: true,
    server: origin,
  });
  assert.equal((await stat(profile)).mode & 0o777, 0o600);
  assert.deepEqual(await cli(["auth", "status"]), account);
  const { trip } = parseVersionedTripPayload(
    await cli(["trips", "create", "--name", "Dinner", "--currency", "USD"]),
  );
  const target = ["--trip", trip.id];
  const payer = trip.participants[0].id;
  const add = [
    "expenses",
    "add",
    ...target,
    "--description",
    "Soup",
    "--currency",
    "USD",
    "--amount",
    "12.50",
    "--date",
    "2026-07-05",
    "--paid-by",
    payer,
    "--split-with",
    payer,
  ];
  const writes = (allowApiWrites: boolean) =>
    browser("PATCH", `/api/trips/${trip.id}`, { allowApiWrites }, 200, cookie);
  const forbidden = { error: { code: "API_ERROR", status: 403 } };
  await cli(add, forbidden);
  await writes(true);
  const saved = parseVersionedTripPayload(await cli(add));
  assert.equal(saved.trip.expenses.length, 1);
  assert.equal(saved.trip.expenses[0].amountMinor, 1250);
  await writes(false);
  await cli(add, forbidden);
  assert.deepEqual(await cli(["expenses", "list", ...target]), {
    expenses: saved.trip.expenses,
  });
  assert.deepEqual(await cli(["auth", "logout"]), {
    authenticated: false,
    server: origin,
  });
  await cli(["auth", "status"], { error: { code: "CONFIG_ERROR" } });
  const active = await browser(
    "GET",
    "/api/auth/tokens",
    undefined,
    200,
    cookie,
  );
  assert.deepEqual(await active.json(), { tokens: [] });

  const token = `otter_api_${randomBytes(32).toString("base64url")}`;
  const id = `token_${randomUUID()}`;
  await browser(
    "POST",
    "/api/auth/tokens",
    { id, name: "Automation", accessToken: token },
    201,
    cookie,
  );
  assert.deepEqual(await cli(["auth", "status"], { token }), account);
  const rename = ["trips", "update", ...target, "--name", "Lunch"];
  await cli(rename, { token, ...forbidden });
  await writes(true);
  await cli(rename, { token });
  assert.partialDeepStrictEqual(await cli(["trips", "list"], { token }), {
    trips: [{ id: trip.id, name: "Lunch", expenseCount: 1 }],
  });
  const read = parseVersionedTripPayload(
    await cli(["trips", "get", ...target], { token }),
  );
  assert.deepEqual(read.trip.expenses, saved.trip.expenses);
  await browser("DELETE", `/api/auth/tokens/${id}`, {}, 200, cookie);
  await cli(["trips", "list"], {
    token,
    error: { code: "API_ERROR", status: 401 },
  });
}

async function nodeSmoke(url: string, home: string) {
  const db = await openNodeDatabase(url);
  try {
    if (!db.dialect) await runMigrations(db, { logger: { log() {} } });
    const app = createApp(db, { exchangeRates: { fetchRate: fixtureRate } });
    await using server = createAdaptorServer({ fetch: app.fetch });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await smoke(`http://127.0.0.1:${address.port}`, home);
  } finally {
    await db.end();
  }
}

async function postgresSmoke(home: string) {
  const password = randomUUID();
  const docker = (...args: string[]) =>
    execFileSync("docker", args, {
      encoding: "utf8",
      timeout: 30000,
      env: { HOME: home, PATH: process.env.PATH, POSTGRES_PASSWORD: password },
    }).trim();
  const container = docker(
    "run",
    "--pull=never",
    "--rm",
    "--tmpfs",
    "/var/lib/postgresql/data",
    "-d",
    "-p",
    "127.0.0.1::5432",
    "-e",
    "POSTGRES_PASSWORD",
    "postgres:17-alpine",
  );
  try {
    docker(
      "exec",
      container,
      "sh",
      "-c",
      "until pg_isready -h 127.0.0.1 -U postgres; do sleep 0.2; done",
    );
    const address = docker("port", container, "5432/tcp");
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    await nodeSmoke(
      `postgresql://postgres:${password}@${address}/postgres`,
      home,
    );
  } finally {
    docker("rm", "-f", container);
  }
}

const target = process.argv[2];
await using directory = await mkdtempDisposable(
  join(tmpdir(), "otter-cli-smoke-"),
);
if (target === "worker") {
  const { startLocalWorker } = await import("../apps/api/worker/local.js");
  const worker = await startLocalWorker({
    directory: join(directory.path, "worker"),
  });
  try {
    await smoke((await worker.ready).origin, directory.path);
  } finally {
    await worker.dispose();
  }
} else if (target === "sqlite") {
  await nodeSmoke(`sqlite://${directory.path}/otter.sqlite`, directory.path);
} else if (target === "postgres") {
  await postgresSmoke(directory.path);
} else {
  throw new Error("Specify sqlite, worker or postgres");
}
console.log(
  `${target}: CLI device login, group writes, expense list, logout and personal token checks passed`,
);
