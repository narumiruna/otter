import type { CreateAppOptions } from "../src/app.js";

export const options: CreateAppOptions = {
  remoteAddress: (context) =>
    context.req.header("cf-connecting-ip") ?? "unknown",
};
