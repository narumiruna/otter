import { Impit } from "impit";
import {
  type FetchVisaRateOptions,
  fetchVisaRate as queryRate,
  type VisaRateQuery,
} from "./fetch.js";

export type {
  FetchVisaRateOptions,
  VisaRate,
  VisaRateFetch,
  VisaRateQuery,
} from "./fetch.js";

export function fetchVisaRate(
  query: VisaRateQuery,
  options: FetchVisaRateOptions = {},
) {
  return queryRate(query, {
    ...options,
    fetch:
      options.fetch ??
      ((url, init) =>
        new Impit({
          browser: "chrome",
          timeout: options.timeoutMs ?? 10_000,
        }).fetch(url, {
          headers: { Accept: "application/json" },
          signal: init.signal ?? undefined,
        })),
  });
}
