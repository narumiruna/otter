import { setTimeout as sleep } from "node:timers/promises";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function checkWorker(
  origin: string,
  tag: string,
  signal: AbortSignal,
) {
  async function get(path: string, status: number, type: string) {
    const response = await fetch(origin + path, { signal, redirect: "error" });
    if (
      response.status !== status ||
      response.headers.get("content-type")?.split(";", 1)[0] !== type
    )
      throw new Error(
        `Unexpected HTTP response from ${path} (${response.status})`,
      );
    return response;
  }

  async function json(response: Response): Promise<Record<string, unknown>> {
    const data: unknown = await response.json().catch(() => null);
    if (!isRecord(data)) throw new Error("Expected a JSON object");
    return data;
  }

  const config = await get("/api/config", 200, "application/json");
  if (config.headers.get("X-Otter-Deployment") !== tag)
    throw new Error(
      "The custom domain is not serving the expected Worker version",
    );
  const settings = await json(config);
  if (
    settings.devLoginCredentials !== null ||
    typeof settings.publicRegistrationEnabled !== "boolean"
  )
    throw new Error("Unexpected production settings");

  for (const path of ["/", "/device"]) {
    const page = await get(path, 200, "text/html");
    if (!(await page.text()).includes('<div id="app"></div>'))
      throw new Error(`Missing Otter app at ${path}`);
  }
  const missing = await get("/api/not-found", 404, "application/json");
  if (typeof (await json(missing)).error !== "string")
    throw new Error("Missing API error");
  const mcp = await get("/mcp", 401, "application/json");
  if (mcp.headers.get("www-authenticate") !== 'Bearer realm="otter"')
    throw new Error("Missing MCP authentication challenge");
}

if (import.meta.main) {
  const { OTTER_WORKER_DOMAIN: domain, DEPLOY_TAG: tag } = process.env;
  if (!domain || !tag) throw new Error("Missing deployment target or tag");
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      await checkWorker(`https://${domain}`, tag, AbortSignal.timeout(10_000));
      console.log(`Verified ${tag} at ${domain}`);
      break;
    } catch (error) {
      if (attempt === 6) {
        console.error(
          "Deployment attempted. Check the live Worker version and domain before retrying.",
        );
        throw error;
      }
      await sleep(5000);
    }
  }
}
