import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { parse } from "yaml";

const source = readFileSync(
  new URL("../.github/workflows/deploy.yml", import.meta.url),
  "utf8",
);
type Step = { run: string; env?: Record<string, string> };
const workflow: { on: unknown; jobs: { deploy: { steps: Step[] } } } =
  parse(source);
const job = workflow.jobs.deploy;
const [build, upload] = job.steps.slice(5);
const account = "ab".repeat(16);
const token = "fixture-token";
const tag = "otter-42-1";
const sha = "cd".repeat(20);
const domain = "otter.narumi.dev";

test("only main dispatches and live Web tags deploy to the protected environment", () => {
  expect(workflow.on).toEqual({
    workflow_dispatch: null,
    push: { tags: ["@narumitw/otter-web@*"] },
  });
  expect(workflow).toMatchObject({
    permissions: { contents: "read" },
    concurrency: { group: "deploy", "cancel-in-progress": false },
  });
  expect(job).toMatchObject({
    if: expect.stringContaining(
      "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'",
    ),
    "runs-on": "ubuntu-latest",
    environment: "production",
    env: {
      OTTER_WORKER_DOMAIN: domain,
      DEPLOY_TAG: `otter-\${{ github.run_id }}-\${{ github.run_attempt }}`,
    },
  });
  expect(source).toContain(
    "github.event_name == 'push' && !github.event.deleted",
  );
  expect(source).not.toMatch(
    /self-hosted|docker|POSTGRES|DATABASE_URL|ENCRYPTION_KEY|TRUST_PROXY|--force|undeploy|continue-on-error/i,
  );
  expect(job.steps).toMatchObject([
    {
      uses: expect.stringMatching(/^actions\/checkout@/),
      with: { "persist-credentials": false },
    },
    {
      uses: expect.stringMatching(/^actions\/setup-node@/),
      with: { "node-version": 26 },
    },
    { run: "npm ci" },
    { run: "npm run build:packages" },
    { run: "npm run build --workspace @narumitw/otter-web" },
    { "working-directory": "apps/api", shell: "bash" },
    { "working-directory": "apps/api", shell: "bash" },
    { run: "node scripts/smoke-worker.ts" },
  ]);
  expect(job.steps.filter((step) => step.env)).toEqual([upload]);
  expect(upload.env).toEqual({
    CLOUDFLARE_ACCOUNT_ID: `\${{ secrets.CLOUDFLARE_ACCOUNT_ID }}`,
    CLOUDFLARE_API_TOKEN: `\${{ secrets.CLOUDFLARE_API_TOKEN }}`,
  });
  expect(source.match(/secrets\./g)).toHaveLength(2);
});

// Execute the workflow's actual Bash steps against a disposable cf binary.
function run(overrides: NodeJS.ProcessEnv = {}) {
  using root = mkdtempDisposableSync(join(tmpdir(), "otter-deploy-"));
  const cwd = join(root.path, "apps/api");
  const bin = join(root.path, "node_modules/.bin");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "cf"),
    `#!/bin/bash
set -eu
echo "$*" >> calls
if [[ "$1" == build ]]; then
  [[ -z "$CLOUDFLARE_API_TOKEN$CLOUDFLARE_ACCOUNT_ID" ]]
  mkdir -p .cloudflare/output/v1/workers/default
  echo "$CONFIG" > .cloudflare/output/v1/workers/default/worker.config.json
  exit "$BUILD_STATUS"
elif [[ "$*" == *--dry-run* ]]; then
  [[ -z "$CLOUDFLARE_API_TOKEN$CLOUDFLARE_ACCOUNT_ID" ]]
  exit "$DRY_RUN_STATUS"
fi
[[ -n "$CLOUDFLARE_API_TOKEN" && -n "$CLOUDFLARE_ACCOUNT_ID" ]]
exit "$UPLOAD_STATUS"
`,
    { mode: 0o700 },
  );
  const config = {
    name: "otter",
    domains: [domain],
    workersDev: false,
    previewUrls: false,
    env: {
      PASSKEY_ORIGIN: { value: `https://${domain}` },
      COOKIE_SECURE: { value: "true" },
      CF_VERSION_METADATA: { type: "version-metadata" },
      RECEIPTS: { name: "otter" },
    },
  };
  for (const step of [build, upload]) {
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run],
      {
        cwd,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          OTTER_WORKER_DOMAIN: domain,
          GITHUB_SHA: sha,
          DEPLOY_TAG: tag,
          BUILD_STATUS: "0",
          DRY_RUN_STATUS: "0",
          UPLOAD_STATUS: "0",
          CONFIG: JSON.stringify(config),
          ...overrides,
          CLOUDFLARE_ACCOUNT_ID:
            step === upload ? (overrides.CLOUDFLARE_ACCOUNT_ID ?? account) : "",
          CLOUDFLARE_API_TOKEN:
            step === upload ? (overrides.CLOUDFLARE_API_TOKEN ?? token) : "",
        },
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.stdout + result.stderr).not.toContain(token);
    expect(result.stdout + result.stderr).not.toContain(account);
    if (result.status !== 0 || step === upload)
      return {
        status: result.status,
        calls: readFileSync(join(cwd, "calls"), "utf8").trim().split("\n"),
      };
  }
  throw new Error("No upload step");
}

const buildCall = "build --mode production";
const dryRun = "deploy --prebuilt --dry-run --no-provision";
const deploy = `deploy --prebuilt --no-provision --tag ${tag} --message ${sha}`;

test("the same build is checked and uploaded, and upload errors propagate", () => {
  const calls = [buildCall, dryRun, deploy];
  expect(run()).toEqual({ status: 0, calls });
  expect(run({ UPLOAD_STATUS: "7" })).toEqual({ status: 7, calls });
  expect(run({ BUILD_STATUS: "8" })).toEqual({ status: 8, calls: [buildCall] });
});

test.each([
  { DRY_RUN_STATUS: "1" },
  { OTTER_WORKER_DOMAIN: "wrong.example.org" },
  { CONFIG: '{"name":"other"}' },
  { CLOUDFLARE_ACCOUNT_ID: "" },
  { CLOUDFLARE_ACCOUNT_ID: "invalid" },
  { CLOUDFLARE_API_TOKEN: "" },
  { CLOUDFLARE_API_TOKEN: "  " },
])(
  "does not upload after failed preflight or invalid configuration: %j",
  (overrides) => {
    const result = run(overrides);
    expect(result.calls).toEqual([buildCall, dryRun]);
    expect(result.status).not.toBe(0);
  },
);
