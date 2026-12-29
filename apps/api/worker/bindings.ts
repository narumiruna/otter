import type { Queryable } from "../src/database.js";
import type { TripCopyTemplate } from "../src/server-trip-copy-store.js";
import type { TripLedger } from "./ledger.js";
import type { AccountRegistry } from "./registry.js";

export type Env = {
  ACCOUNTS: DurableObjectNamespace<AccountRegistry>;
  TRIPS: DurableObjectNamespace<TripLedger>;
  RECEIPTS: R2Bucket;
  ASSETS: Fetcher;
  CF_VERSION_METADATA?: WorkerVersionMetadata;
};
export type LedgerRequest = {
  tripId: string;
  principal: NonNullable<Queryable["principal"]>;

  operationId?: string;
  reservedName?: string;
  template?: TripCopyTemplate;
};
