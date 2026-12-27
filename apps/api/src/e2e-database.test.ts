import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { openE2eDatabase } from "../scripts/e2e-database.js";

const client = vi.hoisted(() => ({ query: vi.fn(), release: vi.fn() }));
const endPool = vi.hoisted(() => vi.fn());
vi.mock("pg", () => ({
  default: {
    Pool: class {
      connect = async () => client;
      end = endPool;
    },
  },
}));
function postgres(name: string, populated: boolean) {
  client.query.mockImplementation(async (sql: string) => ({
    rows: sql.includes("current_database()") ? [{ name, populated }] : [],
  }));
}

afterEach(() => {
  vi.resetAllMocks();
});

test("requires an explicit test database", async () => {
  await expect(openE2eDatabase(undefined)).rejects.toThrow("DATABASE_URL");
});

test("creates and migrates a fresh SQLite file but never reopens it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "otter-e2e-test-"));
  onTestFinished(() => rm(directory, { force: true, recursive: true }));
  const file = join(directory, "otter.sqlite");
  const url = `sqlite://${file}`;
  const db = await openE2eDatabase(url);
  try {
    expect((await db.query("SELECT id FROM users")).rows).toEqual([]);
  } finally {
    await db.end();
  }
  const before = await readFile(file);
  await expect(openE2eDatabase(url)).rejects.toThrow("new SQLite file");
  expect(await readFile(file)).toEqual(before);
});

test.each([
  { name: "otter_dev", populated: false },
  { name: "otter_test", populated: true },
  { name: "otter_e2e_copy", populated: false },
])("rejects $name (populated: $populated) before migration", async (row) => {
  postgres(row.name, row.populated);
  await expect(
    openE2eDatabase("postgres://localhost/otter_test"),
  ).rejects.toThrow("empty PostgreSQL database");
  expect(client.query.mock.calls.map(([sql]) => sql)).toEqual([
    expect.stringContaining("pg_advisory_lock("),
    expect.stringContaining("current_database()"),
    expect.stringContaining("pg_advisory_unlock("),
  ]);
  expect(client.release).toHaveBeenCalled();
  expect(endPool).toHaveBeenCalled();
});

test.each(["otter_test", "otter_e2e"])("migrates empty %s", async (name) => {
  postgres(name, false);
  vi.spyOn(console, "log").mockImplementation(() => {});
  const db = await openE2eDatabase(`postgres://localhost/${name}`);
  expect(client.query.mock.calls[2][0]).toContain(
    "CREATE TABLE IF NOT EXISTS schema_migrations",
  );
  await db.end();
});
