import { defineConfig, devices } from "@playwright/test";

function port(name: string, fallback: string) {
  const value = process.env[name] ?? fallback;
  if (!/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535)
    throw new Error(`Invalid ${name}: use a port from 1 to 65535`);
  return value;
}

const webPort = port("OTTER_E2E_WEB_PORT", "18463");
const apiPort = port("OTTER_E2E_API_PORT", "18464");
const worker = process.env.OTTER_E2E_WORKER === "1";
export const webUrl = `http://127.0.0.1:${webPort}`;
const apiUrl = `http://127.0.0.1:${apiPort}`;

// Wait for the child process itself. A URL probe can see a different server.
export const webServer = {
  command: `npm exec -- vite --host 127.0.0.1 --strictPort --port ${webPort}`,
  env: { OTTER_API_URL: apiUrl },
  reuseExistingServer: false,
  timeout: 120_000,
  wait: { stdout: new RegExp(`Local:\\s+http://127\\.0\\.0\\.1:${webPort}/`) },
};

export default defineConfig({
  expect: { timeout: 8_000 },
  fullyParallel: false,
  reporter: "line",
  retries: process.env.CI ? 1 : 0,
  testDir: "./tests/e2e",
  timeout: 30_000,
  use: {
    ...devices["Desktop Chrome"],
    baseURL: worker ? apiUrl : webUrl,
    locale: "zh-TW",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: worker
    ? {
        command: "npm run build && npm --prefix ../.. run test:serve-worker",
        env: { PORT: apiPort },
        gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
        reuseExistingServer: false,
        timeout: 120_000,
        wait: { stdout: /Worker E2E server ready at/ },
      }
    : [
        webServer,
        {
          command:
            "npm exec --workspace @narumitw/otter-api -- tsx scripts/serve-e2e.ts",
          env: {
            DEV_ADMIN_PASSWORD: "admin1234",
            NODE_ENV: "development",
            PASSWORD_AUTH_TRUST_PROXY: "true",
            PORT: apiPort,
          },
          gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
          reuseExistingServer: false,
          timeout: 120_000,
          wait: { stdout: /E2E API ready/ },
        },
      ],
});
