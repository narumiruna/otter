import { type Queryable, sqlNow } from "./database.js";
import {
  type CapturedExpense,
  recordExpenseChanges,
  requireExpenseVersion,
} from "./server-expense-history.js";
import {
  type LoadedTrip,
  loadTripForUser,
  makeId,
  nowIso,
  type User,
} from "./server-support.js";

const receiptMimeTypes = new Set(["image/jpeg", "image/png", "image/webp"]);

export type ReceiptChange = {
  tripId: string;
  expenseId: string;
  user: User;
  ifMatch: string | undefined;
  upload?: { mimeType: string; body: Buffer | undefined };
};

type ReceiptError = { status: 400 | 404 | 415; error: string };

async function checkChange(
  db: Queryable,
  { tripId, expenseId, user, ifMatch, upload }: ReceiptChange,
): Promise<
  | ReceiptError
  | { archived: true }
  | { image: { mimeType: string; body: Buffer } | null }
> {
  const trip = await loadTripForUser(db, user.id, tripId);
  if (!trip) return { status: 404, error: "找不到旅行" };
  if (trip.archivedAt) return { archived: true };
  const expense = trip.expenses.find((e) => e.id === expenseId);
  if (!expense) return { status: 404, error: "找不到支出" };
  requireExpenseVersion(ifMatch, expense.version);

  if (!upload) return { image: null };
  const { mimeType, body } = upload;
  if (!receiptMimeTypes.has(mimeType))
    return { status: 415, error: "收據只支援 JPEG、PNG 或 WebP 圖片" };
  if (!body?.length) return { status: 400, error: "請選擇收據圖片" };
  return { image: { mimeType, body } };
}

// External storage stages an immutable image before the trip lock. Until the
// transaction commits its ID, it is private and eligible for orphan cleanup.
export async function stageReceipt(
  db: Queryable,
  change: ReceiptChange,
): Promise<string | null> {
  if (!db.receipts || !change.upload) return null;
  const checked = await checkChange(db, change);
  if (!("image" in checked) || !checked.image) return null;
  const id = makeId("receipt");
  await db.receipts.stage(id, checked.image.body);
  return id;
}

export async function changeReceipt(
  db: Queryable,
  before: CapturedExpense[],
  change: ReceiptChange,
  stagedId: string | null,
): Promise<ReceiptError | { archived: true } | { trip: LoadedTrip }> {
  // Revalidate permissions, archive state and version after any external I/O.
  const checked = await checkChange(db, change);
  if (!("image" in checked)) return checked;
  const { tripId, expenseId, user } = change;
  if (checked.image) {
    // expenseMutation converts prefetch failures to null. Never publish an
    // unstaged reference or fall back to a large BLOB on the Worker.
    if (db.receipts && !stagedId) throw new Error("Receipt upload failed");
    await db.query(
      `INSERT INTO receipt_attachments (id, trip_id, expense_id, mime_type, data, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (expense_id) DO UPDATE
       SET id = EXCLUDED.id,
           mime_type = EXCLUDED.mime_type,
           data = EXCLUDED.data,
           created_at = EXCLUDED.created_at`,
      [
        stagedId ?? makeId("receipt"),
        tripId,
        expenseId,
        checked.image.mimeType,
        db.receipts ? Buffer.alloc(0) : checked.image.body,
        nowIso(),
      ],
    );
  } else {
    const deleted = await db.query(
      "DELETE FROM receipt_attachments WHERE trip_id = $1 AND expense_id = $2",
      [tripId, expenseId],
    );
    if (deleted.rowCount === 0) return { status: 404, error: "找不到收據" };
  }

  await recordExpenseChanges(db, tripId, before, user, "receipt");
  const updated = await loadTripForUser(db, user.id, tripId);
  if (!updated) throw new Error("Trip disappeared after receipt change");
  return { trip: updated };
}

export async function readReceipt(
  db: Queryable,
  userId: string,
  tripId: string,
  expenseId: string,
): Promise<{ error: string } | { mimeType: string; data: Uint8Array }> {
  // Read membership, link status and the current reference in one snapshot.
  const current = async () => {
    const result = await db.query<{
      id: string | null;
      mime_type: string | null;
      data: Buffer | null;
    }>(
      `SELECT r.id, r.mime_type, r.data FROM trip_members m
       LEFT JOIN receipt_attachments r ON r.trip_id = m.trip_id AND r.expense_id = $3
       WHERE m.trip_id = $1 AND m.user_id = $2
         AND NOT EXISTS (
           SELECT 1 FROM trip_share_links WHERE guest_user_id = m.user_id
             AND (revoked_at IS NOT NULL OR expires_at <= ${sqlNow(db)})
         )`,
      [tripId, userId, expenseId],
    );
    return result.rows[0];
  };
  const receipt = await current();
  if (!receipt) return { error: "找不到旅行" };
  if (!receipt.id || !receipt.mime_type) return { error: "找不到收據" };
  const data = db.receipts ? await db.receipts.read(receipt.id) : receipt.data;
  if (!data || (db.receipts && (await current())?.id !== receipt.id)) {
    return { error: "找不到收據" };
  }
  return { mimeType: receipt.mime_type, data };
}
