import { expect, test } from "vitest";
import { sqlitePath } from "./database-url.js";

test("PostgreSQL URLs stay on PostgreSQL, including local sockets and SSL options", () => {
  for (const url of [
    "postgres://user:p%40ss@localhost:5432/otter",
    "postgresql://[::1]/otter?sslmode=require",
    "postgres:///otter?host=/var/run/postgresql",
    "postgresql://user@/otter?host=/tmp",
  ])
    expect(sqlitePath(url)).toBeUndefined();
});

test("SQLite uses the exact absolute filename, decoded once", () => {
  expect(sqlitePath("sqlite:///data/otter.sqlite")).toBe("/data/otter.sqlite");
  expect(sqlitePath("sqlite:///data/%E6%97%85%20%E8%A1%8C%25%2520.db")).toBe(
    "/data/旅 行%%20.db",
  );
});

test("rejects invalid database URLs without disclosing the URL", () => {
  for (const url of [
    "",
    "postgres://",
    "postgresql:db",
    "postgres://user:secret@db:bad/db",
    "mysql://user:secret@db/example",
    "file:///data/otter.db",
    ":memory:",
    "sqlite::memory:",
    "sqlite:///:memory:",
    "sqlite:///",
    "sqlite://host/db",
    "sqlite://user:secret@host/db",
    "sqlite:relative.db",
    "sqlite:////host/db",
    "sqlite:///dir/",
    "sqlite:///dir//name",
    "sqlite:///dir/../name",
    "sqlite:///dir/%2E/name",
    "sqlite:///dir/%2fdb",
    "sqlite:///dir/%5cname",
    "sqlite:///dir/db?mode=memory",
    "sqlite:///dir/db#secret",
    "sqlite:///dir/\nname",
    "sqlite:///dir/%00name",
    "sqlite:///dir/%x",
    "sqlite:///dir/db ",
  ]) {
    expect(() => sqlitePath(url)).toThrow(
      /^Invalid DATABASE_URL: [^@]*absolute\/path$/,
    );
  }
});
