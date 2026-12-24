import { options } from "./options.js";
import { AccountRegistry as Registry } from "./registry.js";

export { default, TripLedger } from "./index.js";

process.env.ENCRYPTION_KEY = "25".repeat(32);
options.aiAuth = {
  async login(_provider, method, interaction) {
    if (method === "oauth") {
      interaction.notify({
        type: "auth_url",
        url: "https://provider.invalid/authorize",
      });
      const code = await interaction.prompt({
        type: "manual_code",
        message: "Fixture code",
      });
      return {
        type: "oauth",
        access: `access-${code}`,
        refresh: `refresh-${code}`,
        expires: 9999999999999,
      };
    }
    const key = await interaction.prompt({
      type: "secret",
      message: "Fixture key",
    });
    if (key === "synthetic-rejected") throw new Error(`Rejected ${key}`);
    return { type: "api_key", key };
  },
};

export class AccountRegistry extends Registry {
  override async fetch(request: Request) {
    // Only the test's direct DO stub can reach this path, not the HTTP router.
    if (new URL(request.url).pathname === "/fixture/credential") {
      const row = this.ctx.storage.sql
        .exec<{ encrypted_credential: ArrayBuffer }>(
          "SELECT encrypted_credential FROM user_ai_credentials WHERE provider = 'openai'",
        )
        .one();
      return new Response(row.encrypted_credential);
    }
    return super.fetch(request);
  }
}
