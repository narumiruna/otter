import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { openE2eDatabase } from "../scripts/e2e-database.js";
import { runMigrations } from "../scripts/migrate.js";

const pool = vi.hoisted(() => ({ query: vi.fn(), end: vi.fn() }));
vi.mock("pg", () => ({
  default: {
    Pool: class {
      query = pool.query;
      end = pool.end;
    },
  },
}));
vi.mock("../scripts/migrate.js", () => ({ runMigrations: vi.fn() }));

afterEach(() => {
  vi.clearAllMocks();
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
  pool.query.mockResolvedValueOnce({ rows: [row] });
  await expect(
    openE2eDatabase("postgres://localhost/otter_test"),
  ).rejects.toThrow("empty PostgreSQL database");
  expect(runMigrations).not.toHaveBeenCalled();
  expect(pool.end).toHaveBeenCalled();
});

test.each(["otter_test", "otter_e2e"])("migrates empty %s", async (name) => {
  pool.query.mockResolvedValueOnce({ rows: [{ name, populated: false }] });
  const db = await openE2eDatabase(`postgres://localhost/${name}`);
  expect(runMigrations).toHaveBeenCalledWith(db);
  await db.end();
});
