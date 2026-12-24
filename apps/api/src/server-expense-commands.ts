import { createHash } from "node:crypto";
import {
  changedExpenseFields,
  isExpenseSnapshot,
  parseExpenseOperationId,
  type Trip,
} from "@narumitw/otter-contracts";
import { parseExpenseImportCsv } from "@narumitw/otter-core/csv";
import {
  type ExpenseCategory,
  expenseCategories,
  isExpenseCategory,
  normalizeExpenseTags,
} from "@narumitw/otter-core/expense-metadata";
import {
  type Currency,
  convertExpenseMinor,
  currencyInfo,
  isCurrency,
  parseAmountToMinor,
  toMajor,
} from "@narumitw/otter-core/money";
import {
  findExpenseRevision,
  latestExpenseRevision,
  recordExpenseChanges,
  requireExpenseVersion,
} from "./server-expense-history.js";
import {
  ExpenseRateError,
  expenseExchangeRate,
  rateBridge,
} from "./server-expense-rates.js";
import {
  findExpenseOperation,
  insertExpense,
  updateExpense,
} from "./server-expense-store.js";
import {
  type ChangeResult,
  type ExpenseChange,
  rejectChange,
  updatedTrip,
} from "./server-ledger-command.js";
import {
  type ParticipantShare,
  participantSharesFromBody,
  participantSharesFromExisting,
} from "./server-splits.js";
import {
  isDateOnly,
  makeId,
  nowIso,
  participantExists,
  stringField,
  todayDate,
} from "./server-support.js";
import { visaExpenseSnapshot } from "./server-visa-snapshot.js";

// JSON object order does not change the meaning of a request. Include every
// supplied field so a replay cannot silently replace an earlier create.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function expenseCategoryFromBody(value: unknown): ExpenseCategory {
  if (value == null || value === "") {
    return "其他";
  }
  if (!isExpenseCategory(value)) {
    throw new Error(`分類必須是：${expenseCategories.join("、")}`);
  }
  return value;
}

function expenseParticipantIds(trip: Trip, input: unknown[]): string[] {
  const ids: string[] = [];
  for (const id of new Set(input)) {
    if (typeof id !== "string" || !participantExists(trip, id)) {
      throw new Error("分帳參與者必須是旅行參與者");
    }
    ids.push(id);
  }
  if (ids.length === 0) {
    throw new Error("請至少選擇一位分帳參與者");
  }
  return ids;
}

export async function createExpense(
  scope: ExpenseChange,
  {
    body,
    operationHeader,
    queuedUser,
  }: {
    body: Record<string, unknown>;
    operationHeader?: string;
    queuedUser?: string;
  },
): Promise<ChangeResult> {
  const { db, user, trip, before, candidate } = scope;
  let operationId: string | undefined;
  try {
    operationId = parseExpenseOperationId(operationHeader);
  } catch {
    return rejectChange(400, "支出操作 ID 格式錯誤");
  }

  if (queuedUser && queuedUser !== user.id) {
    return rejectChange(403, "待同步支出屬於其他帳號");
  }
  if (operationId) {
    const guest = await db.query(
      "SELECT 1 FROM trip_share_links WHERE guest_user_id = $1 LIMIT 1",
      [user.id],
    );
    if (guest.rowCount) return rejectChange(403, "訪客不能排隊新增支出");
  }
  const requestHash = operationId
    ? createHash("sha256").update(canonicalJson(body)).digest("hex")
    : undefined;
  if (operationId) {
    const prior = await findExpenseOperation(db, trip.id, user.id, operationId);
    if (prior) {
      if (prior.request_hash !== requestHash)
        return rejectChange(409, "操作 ID 已用於不同的支出");
      return { trip, createdExpenseId: prior.expense_id };
    }
  }
  const description = stringField(body, "description");
  const amountInput = body.amount;
  const currencyValue = body.currency;
  const paidById = stringField(body, "paidById");
  const expenseDate = stringField(body, "expenseDate") ?? todayDate();
  const participantIdsInput = body.participantIds;

  if (!description || description.length > 120) {
    return rejectChange(400, "請輸入 1-120 字的支出描述");
  }
  if (!isCurrency(currencyValue)) {
    return rejectChange(400, "不支援的貨幣");
  }
  if (!paidById || !participantExists(trip, paidById)) {
    return rejectChange(400, "付款人必須是參與者");
  }
  if (!Array.isArray(participantIdsInput)) {
    return rejectChange(400, "請選擇分帳參與者");
  }
  if (!isDateOnly(expenseDate)) {
    return rejectChange(400, "請輸入有效支出日期");
  }

  let category: ExpenseCategory;
  let tags: string[];
  try {
    category = expenseCategoryFromBody(body.category);
    tags = normalizeExpenseTags(body.tags);
  } catch (error) {
    return rejectChange(
      400,
      error instanceof Error ? error.message : "分類或標籤格式錯誤",
    );
  }

  let participantIds: string[];
  try {
    participantIds = expenseParticipantIds(trip, participantIdsInput);
  } catch (error) {
    return rejectChange(
      400,
      error instanceof Error ? error.message : "分帳格式錯誤",
    );
  }

  let amountMinor: number;
  try {
    amountMinor = parseAmountToMinor(String(amountInput ?? ""), currencyValue);
  } catch (error) {
    return rejectChange(
      400,
      error instanceof Error ? error.message : "金額格式錯誤",
    );
  }

  let participantShares: ParticipantShare[] | undefined;
  try {
    participantShares = participantSharesFromBody(
      body,
      participantIds,
      amountMinor,
      currencyValue,
    );
  } catch (error) {
    return rejectChange(
      400,
      error instanceof Error ? error.message : "分帳格式錯誤",
    );
  }

  const expenseId = makeId("expense");
  await insertExpense(db, trip.id, {
    id: expenseId,
    description,
    amountMinor,
    currency: currencyValue,
    category,
    tags,
    paidById,
    expenseDate,
    createdAt: nowIso(),
    participantIds,
    participantShares,
    exchangeRate: expenseExchangeRate(
      trip,
      currencyValue,
      candidate?.visa ?? null,
      amountMinor,
      expenseDate,
    ),
    visaExchangeRate: visaExpenseSnapshot(
      trip,
      { currency: currencyValue, expenseDate, amountMinor },
      candidate?.visa,
    ),
  });

  await recordExpenseChanges(db, trip.id, before, user, "expense");
  if (operationId && requestHash) {
    await db.query(
      `INSERT INTO expense_create_operations (trip_id, user_id, operation_id, request_hash, expense_id)
             VALUES ($1, $2, $3, $4, $5)`,
      [trip.id, user.id, operationId, requestHash, expenseId],
    );
  }

  return {
    trip: await updatedTrip(scope),
    createdExpenseId: expenseId,
    status: 201,
  };
}

type ExpenseVersion = { expenseId: string; ifMatch?: string };

export async function editExpense(
  scope: ExpenseChange,
  {
    body,
    expenseId,
    ifMatch,
  }: ExpenseVersion & { body: Record<string, unknown> },
): Promise<ChangeResult> {
  const { db, user, trip, before, candidate } = scope;
  const expense = trip.expenses.find((item) => item.id === expenseId);
  if (!expense) {
    return rejectChange(404, "找不到支出");
  }
  requireExpenseVersion(ifMatch, expense.version);

  const hasDescription = "description" in body;
  const hasAmount = "amount" in body;
  const hasCurrency = "currency" in body;
  const hasPaidBy = "paidById" in body;
  const hasExpenseDate = "expenseDate" in body;
  const hasParticipantIds = "participantIds" in body;
  const hasSplitMode = "splitMode" in body;
  const hasCategory = "category" in body;
  const hasTags = "tags" in body;
  if (
    !hasDescription &&
    !hasAmount &&
    !hasCurrency &&
    !hasPaidBy &&
    !hasExpenseDate &&
    !hasParticipantIds &&
    !hasSplitMode &&
    !hasCategory &&
    !hasTags
  ) {
    return rejectChange(400, "請提供要更新的支出內容");
  }

  const description = hasDescription
    ? stringField(body, "description")
    : expense.description;
  if (!description || description.length > 120) {
    return rejectChange(400, "請輸入 1-120 字的支出描述");
  }

  let category: ExpenseCategory = expense.category ?? "其他";
  let tags = expense.tags ?? [];
  try {
    if (hasCategory) {
      category = expenseCategoryFromBody(body.category);
    }
    if (hasTags) {
      tags = normalizeExpenseTags(body.tags);
    }
  } catch (error) {
    return rejectChange(
      400,
      error instanceof Error ? error.message : "分類或標籤格式錯誤",
    );
  }

  let currencyValue: Currency = expense.currency;
  if (hasCurrency) {
    if (!isCurrency(body.currency)) {
      return rejectChange(400, "不支援的貨幣");
    }
    currencyValue = body.currency;
  }

  let amountMinor = expense.amountMinor;
  if (hasAmount || currencyValue !== expense.currency) {
    try {
      amountMinor = parseAmountToMinor(
        hasAmount
          ? String(body.amount ?? "")
          : toMajor(expense.amountMinor, expense.currency).toFixed(
              currencyInfo[expense.currency].minorUnits,
            ),
        currencyValue,
      );
    } catch (error) {
      return rejectChange(
        400,
        error instanceof Error ? error.message : "金額格式錯誤",
      );
    }
  }

  const paidById = hasPaidBy ? stringField(body, "paidById") : expense.paidById;
  if (!paidById || !participantExists(trip, paidById)) {
    return rejectChange(400, "付款人必須是參與者");
  }

  const expenseDate = hasExpenseDate
    ? stringField(body, "expenseDate")
    : expense.expenseDate;
  if (!expenseDate || !isDateOnly(expenseDate)) {
    return rejectChange(400, "請輸入有效支出日期");
  }

  let participantIds = expense.participantIds;
  if (hasParticipantIds) {
    const participantIdsInput = body.participantIds;
    if (!Array.isArray(participantIdsInput)) {
      return rejectChange(400, "請選擇分帳參與者");
    }

    try {
      participantIds = expenseParticipantIds(trip, participantIdsInput);
    } catch (error) {
      return rejectChange(
        400,
        error instanceof Error ? error.message : "分帳格式錯誤",
      );
    }
  }

  let participantShares: ParticipantShare[] | undefined;
  const hasExistingShares = (expense.participantShares?.length ?? 0) > 0;
  const shouldReplaceSplits =
    hasParticipantIds ||
    hasSplitMode ||
    ((hasAmount || hasCurrency) && hasExistingShares);
  if (shouldReplaceSplits) {
    try {
      participantShares =
        !hasSplitMode && hasExistingShares
          ? participantSharesFromExisting(
              participantIds,
              amountMinor,
              expense.amountMinor,
              expense.participantShares,
            )
          : participantSharesFromBody(
              body,
              participantIds,
              amountMinor,
              currencyValue,
            );
    } catch (error) {
      return rejectChange(
        400,
        error instanceof Error ? error.message : "分帳格式錯誤",
      );
    }
  }
  const reprice =
    currencyValue !== expense.currency || expenseDate !== expense.expenseDate;
  const exchangeRate = reprice
    ? expenseExchangeRate(
        trip,
        currencyValue,
        candidate?.visa ?? null,
        amountMinor,
        expenseDate,
      )
    : expense.exchangeRate;
  if (!exchangeRate) throw new ExpenseRateError("支出缺少匯率快照");
  const bridge = rateBridge(
    exchangeRate,
    trip.baseCurrency,
    expenseDate,
    candidate?.visa ?? null,
    reprice ? undefined : expense.exchangeRateBridge,
  );
  try {
    convertExpenseMinor(
      amountMinor,
      currencyValue,
      trip.baseCurrency,
      exchangeRate,
      undefined,
      bridge,
      expenseDate,
    );
  } catch {
    throw new ExpenseRateError("支出換算金額超出範圍");
  }
  const changed = await updateExpense(
    db,
    trip.id,
    {
      ...expense,
      description,
      amountMinor,
      currency: currencyValue,
      category,
      tags,
      paidById,
      expenseDate,
      exchangeRate,
      visaExchangeRate: visaExpenseSnapshot(
        trip,
        { ...expense, currency: currencyValue, expenseDate, amountMinor },
        candidate?.visa,
      ),
      exchangeRateBridge: bridge,
      participantIds,
      participantShares,
    },
    shouldReplaceSplits,
  );
  if (!changed) return rejectChange(404, "找不到支出");

  await recordExpenseChanges(db, trip.id, before, user, "expense");
  return { trip: await updatedTrip(scope) };
}

export async function deleteExpense(
  scope: ExpenseChange,
  { expenseId, ifMatch }: ExpenseVersion,
): Promise<ChangeResult> {
  const { db, user, trip, before } = scope;
  const expense = trip.expenses.find((e) => e.id === expenseId);
  if (!expense) return rejectChange(404, "找不到支出");
  requireExpenseVersion(ifMatch, expense.version);
  const deleted = await db.query(
    "DELETE FROM expenses WHERE trip_id = $1 AND id = $2",
    [trip.id, expenseId],
  );
  if (deleted.rowCount === 0) {
    return rejectChange(404, "找不到支出");
  }

  await recordExpenseChanges(db, trip.id, before, user, "expense");

  return { trip: await updatedTrip(scope) };
}

export async function restoreExpense(
  scope: ExpenseChange,
  { expenseId, revisionId, ifMatch }: ExpenseVersion & { revisionId?: string },
): Promise<ChangeResult> {
  const { db, user, trip, before, candidate } = scope;
  const tripId = trip.id;
  if (!revisionId || revisionId.length > 160)
    return rejectChange(400, "請選擇有效的支出版本");
  const selected = await findExpenseRevision(db, tripId, expenseId, revisionId);
  if (!selected) return rejectChange(404, "找不到支出版本");
  const snapshot = selected.snapshot;
  if (!isExpenseSnapshot(snapshot) || snapshot.expense.id !== expenseId)
    return rejectChange(400, "支出版本內容無效");

  const current = trip.expenses.find((expense) => expense.id === expenseId);

  const last = current
    ? undefined
    : await latestExpenseRevision(db, tripId, expenseId);
  if (!current && last?.action !== "deleted")
    return rejectChange(404, "找不到支出");
  requireExpenseVersion(ifMatch, current?.version ?? last?.version);

  const restored = {
    ...snapshot.expense,
    visaExchangeRate: visaExpenseSnapshot(
      trip,
      snapshot.expense,
      candidate?.visa,
    ),
  };
  if (!restored.exchangeRate)
    return rejectChange(409, "支出版本缺少匯率快照，請先遷移資料");
  restored.exchangeRateBridge = rateBridge(
    restored.exchangeRate,
    trip.baseCurrency,
    restored.expenseDate,
    candidate?.visa ?? null,
    restored.exchangeRateBridge,
  );
  const restoredSnapshot = { ...snapshot, expense: restored };
  try {
    convertExpenseMinor(
      restored.amountMinor,
      restored.currency,
      trip.baseCurrency,
      restored.exchangeRate,
      undefined,
      restored.exchangeRateBridge,
      restored.expenseDate,
    );
  } catch {
    return rejectChange(400, "支出版本換算金額超出範圍");
  }
  if (
    !participantExists(trip, restored.paidById) ||
    restored.participantIds.some((id) => !participantExists(trip, id))
  )
    return rejectChange(409, "原版本的付款人或分帳參與者已不在群組中");

  const previous = before.find((expense) => expense.id === expenseId);
  if (
    previous &&
    changedExpenseFields(previous.snapshot, {
      ...restoredSnapshot,
      receipt: previous.snapshot.receipt,
    }).length === 0
  ) {
    return { trip };
  }

  if (current) {
    await updateExpense(db, tripId, restored, true);
  } else {
    await insertExpense(db, tripId, {
      ...restored,
      category: restored.category ?? "其他",
      tags: restored.tags ?? [],
    });
  }
  await recordExpenseChanges(db, tripId, before, user, "version_restore");

  return { trip: await updatedTrip(scope) };
}

export async function importExpenses(
  scope: ExpenseChange,
  csv: string | undefined,
): Promise<ChangeResult> {
  const { db, user, trip, before, candidate } = scope;
  if (!csv) {
    return rejectChange(400, "請選擇 CSV 檔案");
  }

  const participantByName = new Map(
    trip.participants.map((participant) => [
      participant.name.trim().toLocaleLowerCase(),
      participant.id,
    ]),
  );
  const parsed = parseExpenseImportCsv(
    csv,
    trip.participants.map((participant) => participant.name),
  );
  const errors = parsed.errors.map(
    (error) => `第 ${error.row} 列：${error.message}`,
  );
  if (errors.length > 0) {
    return rejectChange(400, "CSV 匯入失敗", errors);
  }
  const expenses = parsed.rows.map((row) => {
    if (!isCurrency(row.currency)) {
      return null;
    }
    const currency = row.currency;
    const category = row.category || "其他";
    if (!isExpenseCategory(category)) {
      errors.push(`第 ${row.rowNumber} 列：分類不支援`);
    }
    let tags: string[] = [];
    try {
      tags = normalizeExpenseTags(row.tags.replaceAll("|", ","));
    } catch (error) {
      errors.push(
        `第 ${row.rowNumber} 列：${error instanceof Error ? error.message : "標籤格式錯誤"}`,
      );
    }
    const paidById = participantByName.get(
      row.paidBy.trim().toLocaleLowerCase(),
    );
    const participantIds = [
      ...new Set(
        row.splitParticipants
          .map((name) => participantByName.get(name.toLocaleLowerCase()))
          .filter((id): id is string => !!id),
      ),
    ];
    const participantShares = row.splitShares?.map((share) => ({
      participantId:
        participantByName.get(share.name.toLocaleLowerCase()) ?? "",
      shareMinor: parseAmountToMinor(share.amount, currency),
    }));
    return {
      amountMinor: parseAmountToMinor(row.amount, currency),
      category,
      currency,
      description: row.description,
      expenseDate: row.date,
      paidById,
      participantIds,
      participantShares,
      tags,
    };
  });
  if (errors.length > 0 || expenses.some((expense) => !expense?.paidById)) {
    return rejectChange(400, "CSV 匯入失敗", errors);
  }

  for (const expense of expenses) {
    if (!expense?.paidById) {
      continue;
    }
    await insertExpense(db, trip.id, {
      ...expense,
      paidById: expense.paidById,
      id: makeId("expense"),
      createdAt: nowIso(),
      visaExchangeRate: visaExpenseSnapshot(trip, expense, candidate?.visa),
      exchangeRate: expenseExchangeRate(
        trip,
        expense.currency,
        candidate?.visa ?? null,
        expense.amountMinor,
        expense.expenseDate,
      ),
    });
  }

  await recordExpenseChanges(db, trip.id, before, user, "csv_import");

  return { trip: await updatedTrip(scope), status: 201 };
}
