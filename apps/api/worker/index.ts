import type { Env } from "./bindings.js";

export { TripLedger } from "./ledger.js";
export { AccountRegistry } from "./registry.js";

export default {
  async fetch(request: Request, env: Env) {
    const path = new URL(request.url).pathname;
    if (path !== "/mcp" && path !== "/api" && !path.startsWith("/api/"))
      return env.ASSETS.fetch(request);
    const result = await env.ACCOUNTS.getByName("global").fetch(request);
    const tag = env.CF_VERSION_METADATA?.tag;
    if (path !== "/api/config" || !tag || !/^otter-\d+-\d+$/.test(tag))
      return result;

    // Only publish CI deployment identifiers, never arbitrary operator tags.
    const response = new Response(result.body, result);
    response.headers.set("X-Otter-Deployment", tag);
    return response;
  },
} satisfies ExportedHandler<Env>;
