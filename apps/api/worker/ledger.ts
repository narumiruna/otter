import { DurableObject } from "cloudflare:workers";
import { createApi } from "../src/app.js";
import { createExchangeRateService } from "../src/server-exchange-rates.js";
import {
  apiWritesDisabledMessage,
  loadTripForUser,
} from "../src/server-support.js";
import {
  copyTripTemplate,
  type TripCopyTemplate,
} from "../src/server-trip-copy-store.js";
import { tripSummaries } from "../src/server-trips.js";
import type { Env, LedgerRequest } from "./bindings.js";
import { options } from "./options.js";
import { LedgerReceipts } from "./receipt-storage.js";
import { database, migrate, schedule } from "./storage.js";
import { LedgerOutbox, type Projection } from "./trip-index.js";

export class TripLedger extends DurableObject<Env> {
  protected readonly outbox: LedgerOutbox;
  private readonly receipts: LedgerReceipts;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(ctx.storage, "ledger");
    this.outbox = new LedgerOutbox(ctx.storage.sql);
    this.receipts = new LedgerReceipts(ctx.storage, env.RECEIPTS);
  }

  async summary(userId: string) {
    // This query checks the current membership, not the index in AccountRegistry.
    const [trip] = await tripSummaries(database(this.ctx.storage), userId);
    return trip;
  }

  async template(
    tripId: string,
    userId: string,
    token: boolean,
  ): Promise<TripCopyTemplate | { error: string; status: 403 | 404 }> {
    const trip = await loadTripForUser(
      database(this.ctx.storage),
      userId,
      tripId,
    );
    if (!trip) return { error: "找不到旅行", status: 404 };
    if (token && !trip.allowApiWrites)
      return { error: apiWritesDisabledMessage, status: 403 };
    if (trip.currentUserRole !== "owner")
      return { error: "只有擁有者可複製群組", status: 403 };
    return {
      name: trip.name,
      baseCurrency: trip.baseCurrency,
      visaSettlementEnabled: trip.visaSettlementEnabled,
      visaSettlementCurrency: trip.visaSettlementCurrency,
      participants: trip.participants.map(({ name }) => ({ name })),
      exchangeRates: trip.exchangeRates,
    };
  }

  async handle(
    request: Request,
    input: LedgerRequest,
  ): Promise<{ response: Response; event?: Projection }> {
    const { tripId, operationId, principal, template, reservedName } = input;
    const storage = this.ctx.storage;
    const path = new URL(request.url).pathname;
    const creating =
      !!template || path === "/api/trips" || path === "/api/trips/restore";
    const db = database(
      storage,
      {
        principal,
        ensureMemberReference(id) {
          // Local FK reference only. No login data crosses the object boundary.
          // The registry supplies current profile data on authorized requests.
          storage.sql.exec(
            "INSERT INTO users(id, username, name) VALUES (?, ?, 'Member') ON CONFLICT (id) DO NOTHING",
            id,
            id,
          );
        },
        receipts: this.receipts,
        newTripId: creating ? tripId : undefined,
        reservedName,
      },
      async (txn) => {
        if (reservedName) {
          const row = storage.sql
            .exec("SELECT name FROM trips WHERE id=?", tripId)
            .one();
          if (row.name !== reservedName)
            throw new Error("Trip reservation mismatch");
        }
        this.receipts.onCommit();
        this.outbox.record(tripId, operationId);
        await schedule(txn, Date.now() + 10_000);
      },
    );
    const user = principal.user;
    let response: Response;
    if (operationId && this.outbox.committed(operationId)) {
      if (!user) throw new Error("Missing trip owner");
      response = await this.readCommitted(
        db,
        tripId,
        user.id,
        creating ? 201 : 200,
      );
    } else {
      if (template && user) {
        await db.transaction((client) =>
          copyTripTemplate(client, user.id, template),
        );
        response = await this.readCommitted(db, tripId, user.id, 201);
      } else {
        response = await createApi(db, { ...options, scope: "ledger" }).fetch(
          request,
        );
      }
    }
    return { response, event: this.outbox.pending() };
  }

  private async readCommitted(
    db: ReturnType<typeof database>,
    id: string,
    userId: string,
    status: number,
  ) {
    const trip = await loadTripForUser(db, userId, id);
    if (!trip) return Response.json({ error: "找不到旅行" }, { status: 404 });
    return Response.json(
      await createExchangeRateService(options.exchangeRates).buildTripPayload(
        trip,
      ),
      { status },
    );
  }

  recover(operationId: string) {
    return this.ctx.storage.transactionSync(() =>
      this.outbox.recover(operationId),
    );
  }

  ack(version: number) {
    this.outbox.ack(version);
  }

  async alarm() {
    const event = this.outbox.pending();
    if (event) {
      await schedule(this.ctx.storage, Date.now() + 60_000);
      try {
        await this.env.ACCOUNTS.getByName("global").project(event);
        this.outbox.ack(event.version);
      } catch {
        // Keep the last projection pending. Receipt cleanup has its own retries.
      }
    }
    await this.receipts.cleanup();
  }
}
