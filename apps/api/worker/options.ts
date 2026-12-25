import type { CreateAppOptions } from "../src/app.js";

export const options: CreateAppOptions = {
  passkeys: { requestOrigin: (request) => new URL(request.url).origin },
  remoteAddress: (context) =>
    context.req.header("cf-connecting-ip") ?? "unknown",
};
