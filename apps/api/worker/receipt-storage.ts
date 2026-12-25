import type { DurableObjectStorage, R2Bucket } from "@cloudflare/workers-types";
import type { ReceiptStorage } from "../src/server-receipts.js";

// Leave a margin beyond the 30-day Durable Object recovery window.
const retentionMs = 31 * 24 * 60 * 60 * 1000;
const retryMs = 60_000;

export class LedgerReceipts implements ReceiptStorage {
  private readonly storage: DurableObjectStorage;
  private readonly bucket: R2Bucket;

  constructor(storage: DurableObjectStorage, bucket: R2Bucket) {
    this.storage = storage;
    this.bucket = bucket;
  }

  async stage(id: string, body: Buffer): Promise<void> {
    // A retry in a different ledger or after recovery must not reuse a key.
    const key = `receipts/${id}/${crypto.randomUUID()}`;
    const due = Date.now() + retentionMs;
    await this.schedule(due);
    this.storage.sql.exec(
      `INSERT INTO receipt_objects (id, object_key, state, cleanup_at)
       VALUES (?, ?, 'uploading', ?)`,
      id,
      key,
      due,
    );
    await this.storage.sync();

    // If the response is lost, keep the journal entry for cleanup.
    const object = await this.bucket.put(key, body, {
      onlyIf: { etagDoesNotMatch: "*" },
    });
    if (!object) {
      // A failed precondition means the key belongs to another upload.
      this.storage.sql.exec(
        "DELETE FROM receipt_objects WHERE id = ? AND object_key = ?",
        id,
        key,
      );
      throw new Error("Receipt key already exists");
    }
    this.storage.sql
      .exec(
        `UPDATE receipt_objects SET state = 'staged'
       WHERE id = ? AND object_key = ? AND state = 'uploading' RETURNING id`,
        id,
        key,
      )
      .one();
  }

  async read(id: string): Promise<Uint8Array | null> {
    const [row] = this.storage.sql
      .exec<{ object_key: string }>(
        `SELECT object_key FROM receipt_objects JOIN receipt_attachments USING (id)
       WHERE id = ? AND state = 'active'`,
        id,
      )
      .toArray();
    if (!row) return null;
    const object = await this.bucket.get(row.object_key);
    return object ? new Uint8Array(await object.arrayBuffer()) : null;
  }

  // Called inside the ledger transaction. The triggers mark only the rows
  // detached by this transaction, including removals by foreign key cascade.
  onCommit(): void {
    this.storage.sql.exec(
      "UPDATE receipt_objects SET cleanup_at = ? WHERE cleanup_at = 0",
      Date.now() + retentionMs,
    );
  }

  nextCleanupAt(): number | null {
    return this.storage.sql
      .exec<{ due: number | null }>(
        "SELECT min(cleanup_at) AS due FROM receipt_objects WHERE cleanup_at > 0",
      )
      .one().due;
  }

  private async schedule(due: number): Promise<void> {
    // The ledger also uses this alarm to deliver index changes.
    const alarm = await this.storage.getAlarm();
    if (alarm === null || due < alarm) await this.storage.setAlarm(due);
  }

  async cleanup(): Promise<void> {
    const now = Date.now();
    // Claim a bounded batch before R2 I/O. A crash or a partial R2 delete
    // leaves the same immutable keys eligible for an idempotent retry.
    const batch = this.storage.sql
      .exec<{ id: string; object_key: string }>(
        `UPDATE receipt_objects SET state = 'deleting', cleanup_at = ?
       WHERE id IN (
         SELECT id FROM receipt_objects WHERE cleanup_at > 0 AND cleanup_at <= ?
         ORDER BY cleanup_at LIMIT 32
       ) AND NOT EXISTS (
         SELECT 1 FROM receipt_attachments WHERE id = receipt_objects.id
       )
       RETURNING id, object_key`,
        now + retryMs,
        now,
      )
      .toArray();

    const next = this.nextCleanupAt();
    if (next !== null) await this.schedule(Math.max(next, now + 1000));
    if (!batch.length) return;
    try {
      await this.bucket.delete(batch.map((row) => row.object_key));
    } catch {
      // The retry alarm is already set. Do not block index delivery.
      return;
    }
    this.storage.transactionSync(() => {
      for (const row of batch) {
        this.storage.sql.exec(
          "DELETE FROM receipt_objects WHERE id = ? AND object_key = ? AND state = 'deleting'",
          row.id,
          row.object_key,
        );
      }
    });
  }
}
