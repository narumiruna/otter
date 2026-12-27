import { afterEach, expect, test, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

test("local E2E starts its own loopback servers on non-application ports", async () => {
  vi.stubEnv("CI", undefined);
  vi.stubEnv("DATABASE_URL", "postgres://localhost/otter_test");
  vi.stubEnv("OTTER_E2E_WORKER", undefined);
  vi.stubEnv("OTTER_E2E_WEB_PORT", undefined);
  vi.stubEnv("OTTER_E2E_API_PORT", undefined);
  const { default: config } = await import("../playwright.config.js");
  expect(config.use?.baseURL).toBe("http://127.0.0.1:18463");
  const servers = config.webServer;
  if (!Array.isArray(servers)) throw new Error("Expected Vite and API");
  expect(servers).toHaveLength(2);
  expect(servers[0].command).toContain(
    "--host 127.0.0.1 --strictPort --port 18463",
  );
  expect(servers[0].env?.OTTER_API_URL).toBe("http://127.0.0.1:18464");
  expect(servers[1].env?.PORT).toBe("18464");
  for (const server of servers) {
    expect(server.reuseExistingServer).toBe(false);
    expect(server.wait?.stdout).toBeInstanceOf(RegExp);
    expect(server.url).toBeUndefined();
    expect(server.port).toBeUndefined();
  }
});

test("interface tests stay on Vite without a proxy even in Worker mode", async () => {
  vi.stubEnv("OTTER_E2E_WORKER", "1");
  vi.stubEnv("OTTER_E2E_WEB_PORT", "19463");
  vi.stubEnv("OTTER_E2E_API_PORT", "19464");
  const { default: worker } = await import("../playwright.config.js");
  const { default: ui } = await import("../playwright.interface.config.js");
  expect(worker.use?.baseURL).toBe("http://127.0.0.1:19464");
  expect(worker.webServer).toMatchObject({
    env: { PORT: "19464" },
    reuseExistingServer: false,
  });
  expect(ui.use?.baseURL).toBe("http://127.0.0.1:19463");
  expect(ui.webServer).toMatchObject({
    env: { OTTER_API_URL: "" },
    reuseExistingServer: false,
  });
  vi.stubEnv("OTTER_API_URL", "");
  const { default: vite } = await import("../vite.config.js");
  expect(vite.server?.proxy).toBeUndefined();
});

test.each(["0", "65536", "18463/other", "18463 --host example.com"])(
  "rejects invalid port %s before starting a server",
  async (value) => {
    vi.stubEnv("OTTER_E2E_WEB_PORT", value);
    await expect(import("../playwright.config.js")).rejects.toThrow(
      "Invalid OTTER_E2E_WEB_PORT",
    );
  },
);
