import type { Env } from "./bindings.js";

export { TripLedger } from "./ledger.js";
export { AccountRegistry } from "./registry.js";

export default {
  async fetch(request: Request, env: Env) {
    const path = new URL(request.url).pathname;
    if (path !== "/mcp" && path !== "/api" && !path.startsWith("/api/"))
      return env.ASSETS.fetch(request);
    return env.ACCOUNTS.getByName("global").fetch(request);
  },
} satisfies ExportedHandler<Env>;
