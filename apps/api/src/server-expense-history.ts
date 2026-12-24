import {
  changedExpenseFields,
  type ExpenseHistoryPage,
  type ExpenseRevision,
  type ExpenseSnapshot,
  type ExpenseVersionErrorCode,
  parseExpenseIfMatch,
  type RevisionSource,
} from "@narumitw/otter-contracts";
import type { Queryable } from "./database.js";
import { iso, makeId, type User } from "./server-support.js";

export class ExpenseVersionError extends Error {
  constructor(
    readonly status: 400 | 412 | 428,
    readonly code: ExpenseVersionErrorCode,
    message: string,
  ) {
    super(message);
  }
}
export function requireExpenseVersion(
  header: string | undefined,
  currentVersion: number | undefined,
): void {
  let version: number | undefined;
  try {
    version = parseExpenseIfMatch(header);
  } catch {
    throw new ExpenseVersionError(
      400,
      "EXPENSE_VERSION_INVALID",
      "支出版本格式錯誤",
    );
  }
  if (version === undefined)
    throw new ExpenseVersionError(
      428,
      "EXPENSE_VERSION_REQUIRED",
      "請提供支出版本，重新載入後再試",
    );
  if (version !== currentVersion)
    throw new ExpenseVersionError(
      412,
      "EXPENSE_VERSION_CONFLICT",
      "支出已被修改，請查看最新內容後重新確認",
    );
}
export type CapturedExpense = {
  id: string;
  version: number;
  snapshot: ExpenseSnapshot;
};
export async function captureExpenses(
  client: Queryable,
  tripId: string,
): Promise<CapturedExpense[]> {
  const result = await client.query<CapturedExpense>(
    client.dialect === "sqlite"
      ? "SELECT id, version, snapshot FROM expense_snapshots WHERE trip_id = $1 ORDER BY id"
      : "SELECT id, version, expense_revision_snapshot(expenses) AS snapshot FROM expenses WHERE trip_id = $1 ORDER BY id",
    [tripId],
  );
  return result.rows;
}
// Caller owns a transaction and the trip lock. Names are display context, not
// expense edits. Deletions keep their final snapshot independently of live FKs.
export async function recordExpenseChanges(
  client: Queryable,
  tripId: string,
  before: CapturedExpense[],
  actor: Pick<User, "id" | "name"> | null,
  source: RevisionSource,
): Promise<void> {
  const after = await captureExpenses(client, tripId);
  const previous = new Map(before.map((e) => [e.id, e]));
  const current = new Map(after.map((e) => [e.id, e]));
  for (const id of new Set([...previous.keys(), ...current.keys()])) {
    const old = previous.get(id);
    const next = current.get(id);
    if (
      old &&
      next &&
      changedExpenseFields(old.snapshot, next.snapshot).length === 0
    )
      continue;
    const snapshot = next?.snapshot ?? old?.snapshot;
    if (!snapshot) continue;
    // An expense may have been deleted and restored with its original ID.
    // Continue its history instead of colliding with the old version 1.
    const last =
      !old && next
        ? await latestExpenseRevision(client, tripId, id)
        : undefined;
    const version = (old?.version ?? last?.version ?? 0) + 1;
    if (next && version !== next.version)
      await client.query(
        "UPDATE expenses SET version = $3 WHERE trip_id = $1 AND id = $2",
        [tripId, id, version],
      );
    await client.query(
      `INSERT INTO expense_revisions (id, trip_id, expense_id, version, action, source, actor, snapshot)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        makeId("revision"),
        tripId,
        id,
        version,
        !next ? "deleted" : old ? "updated" : last ? "restored" : "created",
        source,
        actor ? JSON.stringify({ id: actor.id, name: actor.name }) : null,
        JSON.stringify(snapshot),
      ],
    );
  }
}

type RevisionRow = {
  id: string;
  expense_id: string;
  version: number;
  action: ExpenseRevision["action"];
  source: ExpenseRevision["source"];
  actor: ExpenseRevision["actor"];
  recorded_at: Date | string;
  snapshot: ExpenseSnapshot;
  previous_snapshot: ExpenseSnapshot | null;
};

export async function findExpenseRevision(
  db: Queryable,
  tripId: string,
  expenseId: string,
  revisionId: string,
) {
  const result = await db.query<Pick<RevisionRow, "snapshot">>(
    "SELECT snapshot FROM expense_revisions WHERE trip_id = $1 AND expense_id = $2 AND id = $3",
    [tripId, expenseId, revisionId],
  );
  return result.rows.at(0);
}

export async function latestExpenseRevision(
  db: Queryable,
  tripId: string,
  expenseId: string,
) {
  const result = await db.query<Pick<RevisionRow, "action" | "version">>(
    "SELECT action, version FROM expense_revisions WHERE trip_id = $1 AND expense_id = $2 ORDER BY version DESC LIMIT 1",
    [tripId, expenseId],
  );
  return result.rows.at(0);
}

export async function hasTripMembership(
  db: Queryable,
  tripId: string,
  userId: string,
) {
  const access = await db.query(
    "SELECT 1 FROM trip_members WHERE trip_id = $1 AND user_id = $2",
    [tripId, userId],
  );
  return access.rows.length > 0;
}

export async function expenseHistoryPage(
  db: Queryable,
  tripId: string,
  userId: string,
  {
    limit,
    cursor,
    expenseId,
  }: { limit: number; cursor?: string; expenseId?: string },
): Promise<ExpenseHistoryPage | undefined> {
  if (cursor !== undefined) {
    const found = await db.query(
      "SELECT 1 FROM expense_revisions WHERE trip_id = $1 AND id = $2 AND (CAST($3 AS text) IS NULL OR expense_id = $3)",
      [tripId, cursor, expenseId ?? null],
    );
    if (!found.rowCount) return undefined;
  }
  const result = await db.query<RevisionRow>(
    `SELECT r.*, previous.snapshot AS previous_snapshot
       FROM expense_revisions r
       LEFT JOIN expense_revisions previous ON previous.trip_id = r.trip_id AND previous.expense_id = r.expense_id AND previous.version = r.version - 1
       WHERE r.trip_id = $1 AND EXISTS (SELECT 1 FROM trip_members m WHERE m.trip_id = r.trip_id AND m.user_id = $2)
         AND (CAST($3 AS text) IS NULL OR r.expense_id = $3)
         AND (CAST($4 AS text) IS NULL OR (r.recorded_at, r.id) < (SELECT recorded_at, id FROM expense_revisions WHERE trip_id = $1 AND id = $4))
       ORDER BY r.recorded_at DESC, r.id DESC LIMIT $5`,
    [tripId, userId, expenseId ?? null, cursor ?? null, limit + 1],
  );
  const latest = expenseId
    ? ((
        await db.query<Pick<ExpenseRevision, "version" | "action">>(
          `SELECT r.version, r.action FROM expense_revisions r
               WHERE r.trip_id = $1 AND r.expense_id = $2
                 AND EXISTS (SELECT 1 FROM trip_members m WHERE m.trip_id = r.trip_id AND m.user_id = $3)
               ORDER BY r.version DESC LIMIT 1`,
          [tripId, expenseId, userId],
        )
      ).rows[0] ?? null)
    : undefined;
  const rows = result.rows.slice(0, limit);
  const revisions: ExpenseRevision[] = rows.map((row) => ({
    id: row.id,
    expenseId: row.expense_id,
    version: row.version,
    action: row.action,
    source: row.source,
    actor: row.actor,
    recordedAt: iso(row.recorded_at),
    snapshot: row.snapshot,
    previousSnapshot: row.previous_snapshot,
    changedFields: row.previous_snapshot
      ? changedExpenseFields(row.previous_snapshot, row.snapshot)
      : [],
  }));

  return {
    revisions,
    nextCursor: result.rows.length > limit ? (rows.at(-1)?.id ?? null) : null,
    ...(expenseId ? { latestRevision: latest } : {}),
  };
}
