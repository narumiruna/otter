import { afterEach, expect, test, vi } from "vitest";
import { checkWorker } from "./smoke-worker.js";

const origin = "https://otter.example.org";
const tag = "otter-123-2";
const html = () =>
  new Response('<div id="app"></div>', {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
const settings = {
  publicRegistrationEnabled: false,
  devLoginCredentials: null,
};

function fixture(overrides: Record<string, Response> = {}) {
  const responses: Record<string, Response> = {
    "/": html(),
    "/device": html(),
    "/api/config": Response.json(settings, {
      headers: { "X-Otter-Deployment": tag },
    }),
    "/api/not-found": Response.json({ error: "找不到 API" }, { status: 404 }),
    "/mcp": Response.json(
      { error: "Unauthorized" },
      { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="otter"' } },
    ),
    ...overrides,
  };
  const get = vi.fn<typeof fetch>(async (url, options) => {
    options?.signal?.throwIfAborted();
    const path = new URL(String(url));
    expect(path.origin).toBe(origin);
    expect(options).toEqual({
      redirect: "error",
      signal: expect.any(AbortSignal),
    });
    return responses[path.pathname];
  });
  vi.stubGlobal("fetch", get);
  return get;
}

afterEach(() => vi.unstubAllGlobals());

test("checks the live deployment and all public routes with unauthenticated GETs", async () => {
  const get = fixture();
  await checkWorker(origin, tag, AbortSignal.timeout(1000));
  expect(
    get.mock.calls.map(([url]) => String(url).slice(origin.length)).sort(),
  ).toEqual(["/", "/api/config", "/api/not-found", "/device", "/mcp"]);
});

test("rejects a previous Worker, a self-hosted response and a timeout", async () => {
  fixture();
  await expect(
    checkWorker(origin, "otter-123-1", AbortSignal.timeout(1000)),
  ).rejects.toThrow("version");
  fixture({ "/api/config": Response.json(settings) });
  await expect(
    checkWorker(origin, tag, AbortSignal.timeout(1000)),
  ).rejects.toThrow("version");
  fixture();
  await expect(
    checkWorker(origin, tag, AbortSignal.abort(new Error("timeout"))),
  ).rejects.toThrow("timeout");
});

test.each([
  [
    "/device",
    new Response("unrelated", { headers: { "Content-Type": "text/html" } }),
  ],
  [
    "/api/config",
    Response.json(
      { ...settings, devLoginCredentials: {} },
      { headers: { "X-Otter-Deployment": tag } },
    ),
  ],
  ["/api/not-found", html()],
  ["/mcp", Response.json({}, { status: 401 })],
] as const)("rejects unexpected content at %s", async (path, response) => {
  fixture({ [path]: response });
  await expect(
    checkWorker(origin, tag, AbortSignal.timeout(1000)),
  ).rejects.toThrow();
});
