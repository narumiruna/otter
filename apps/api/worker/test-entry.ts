import { fixtureRate } from "../src/fixture-rate.js";
import { options } from "./options.js";

options.exchangeRates = { fetchRate: fixtureRate };

export { AccountRegistry, default, TripLedger } from "./index.js";
