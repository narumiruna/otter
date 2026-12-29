# 部署與安全設定

## 選擇站台

1. [PostgreSQL 自架](#docker-compose) 是預設方式。既有站台沿用原本的 Compose project、`otter-dev-postgres` volume 或外部資料庫。
2. [SQLite 自架](#sqlite-自架) 適用於單一實例與本機持久磁碟。兩種自架方式共用 Node.js image，不需要 Cloudflare CLI、Cloudflare 帳號或 R2。
3. [Cloudflare Workers](#cloudflare-workers) 是本站 [GitHub Deploy](#github-deploy-workflow) 的發布目標。可在本機模擬，正式環境須另行驗收。

每站使用一個資料來源、獨立憑證及一個公開 HTTPS origin。並行部署時分開資料目錄、port 與 hostname；只換 port 不能隔離 cookie。帳號、Session、分享連結、帳本與離線操作不跨站同步。修改 `DATABASE_URL` 或 DNS 不會搬移資料；產品 JSON 只能複製群組，不是整站備份。

升級前由該站維護者保留舊版本、完整備份與另存的金鑰，先在隔離副本演練升級及回復，再核准切換。驗收失敗立即停寫；只能退回可讀取目前 schema 的版本。已接受新寫入時先核對並銜接資料，不可用舊備份覆蓋現況，也不可切到另一個站台。跨後端搬遷須另訂保留 ID、歷史、權限、收據、去重紀錄與 Passkey RP ID 的計畫及停寫窗口。

## Docker Compose

啟動 app 與 PostgreSQL：

```bash
docker compose up --build
```

App 位於 <http://localhost:17463>。Container 啟動時會先套用 migrations；PostgreSQL host port 只綁定至 `127.0.0.1:55432`。

`otter` 與 `postgres` 都使用 `restart: unless-stopped`。Docker engine 啟動後，未手動停止的 containers 會自動啟動；手動停止的 containers 不會自動恢復。Mac 重開機後，仍須確保 Docker Desktop 或 Docker daemon 已啟動。

修改 `compose.yaml` 不會立即更新既有 containers。請使用原部署的 secrets 與相同 Compose project，重新執行 `docker compose up --detach --wait --wait-timeout 120` 以套用 policy；這可能重新建立 containers，但會保留既有資料 volume。

正式環境至少要提供安全的資料庫密碼與公開的 HTTPS origin：

```bash
POSTGRES_PASSWORD=change-me \
PASSKEY_ORIGIN=https://otter.example.com \
docker compose up --detach --build
```

資料庫初始化後，修改 `POSTGRES_PASSWORD` 不會自動修改既有 PostgreSQL 使用者密碼。

使用外部 PostgreSQL 時，只啟動 `otter` service 並略過 bundled PostgreSQL dependency：

```bash
DATABASE_URL=postgres://user:password@db.example.com:5432/otter \
PASSKEY_ORIGIN=https://otter.example.com \
docker compose up --detach --build --no-deps otter
```

`--no-deps` 可避免 Compose 啟動及等待未使用的 bundled PostgreSQL；若省略此選項，Compose 仍會啟動 `postgres` service。

升級時先[備份並演練回復](#備份與回復)，再用原設定重建 app。若 migration 失敗，檢查原 DB 連線、權限及[歷史匯率切換條件](visa-rate-cutover.md)，修正後重跑。不要以 `docker compose down -v` 回退。

## SQLite 自架

從 repository root 擇一執行：

1. Docker Compose（只啟動 `otter`，不用 `POSTGRES_PASSWORD`）：

   ```bash
   docker compose -p otter-sqlite -f compose.sqlite.yaml up --build
   ```

   預設開啟 <http://localhost:17463>。需要另一個 host port 時設定 `OTTER_PORT`。容器固定使用 `sqlite:///data/otter.sqlite`；`otter-sqlite-data` 掛載整個 `/data`，須允許非 root 的 `node` 使用者讀寫。
2. Node.js 26（不需 Docker，資料目錄須在 repository 外）：

   ```bash
   npm ci
   npm run build
   mkdir -p -m 700 "$HOME/otter-data"
   DATABASE_URL="sqlite://$HOME/otter-data/otter.sqlite" npm start
   ```

`npm start` 與容器啟動時都先套用 migrations，再提供 Web 與 API。只遷移不啟動時，使用相同的 `DATABASE_URL` 執行 `npm run migrate`。SQLite 將收據以 BLOB 存在同一資料庫。只支援單一 app 實例，不可用網路檔案系統或多副本共寫。

升級前停寫並備份，停止舊實例後再升級。沿用相同 project、Compose 檔與 volume，或原本的絕對路徑，重新建置並啟動。核對 log 是開啟既有檔案而非建立新檔。若意外出現空庫，立即停機並找回原掛載。若啟動失敗，檢查路徑、寫入權限、空間、鎖定及 schema 版本。損壞或版本過新時保留原始檔案，不要刪檔重建或改用其他後端。

### SQLite 備份與還原

使用 Node.js 26 的 `node:sqlite` backup API 建立一致快照。**不可只複製執行中資料庫的主檔**，已提交資料可能仍在 WAL。以下在直接執行 Node 的主機上操作；每次新建私人目錄，任一步驟失敗即停止。

```bash
set -e
umask 077
snapshot="$(mktemp -d "$HOME/otter-backup.XXXXXX")/otter.sqlite"
node --input-type=module - "$HOME/otter-data/otter.sqlite" "$snapshot" <<'JS'
import { backup, DatabaseSync } from "node:sqlite";
process.umask(0o077);
const db = new DatabaseSync(process.argv[2], { readOnly: true });
try {
  await backup(db, process.argv[3]);
} finally {
  db.close();
}
JS
```

Compose 可將上例 `node` 行換成 `docker compose -p otter-sqlite -f compose.sqlite.yaml exec -T otter node --input-type=module - /data/otter.sqlite /tmp/otter-backup.sqlite <<'JS'`，沿用同一段 JS。先確認容器內目的檔不存在。成功後用 `docker compose -p otter-sqlite -f compose.sqlite.yaml cp otter:/tmp/otter-backup.sqlite "$snapshot"` 取出快照並移除容器內的副本。將快照加密保存於另一個儲存裝置，金鑰分開保管。

還原時先停止寫入實例，保留原目錄（含對應的 `-wal`、`-shm`）。在隔離主機使用與備份相容的版本，將 `snapshot` 指向解密後的快照，不要混入原目錄的 WAL：

```bash
set -e
restore="$(mktemp -d "$HOME/otter-restore.XXXXXX")"
install -m 600 "$snapshot" "$restore/otter.sqlite"
DATABASE_URL="sqlite://$restore/otter.sqlite" npm run migrate
DATABASE_URL="sqlite://$restore/otter.sqlite" npm start
```

SQLite runner 會執行 `PRAGMA integrity_check` 與 `PRAGMA foreign_key_check`，須分別為 `ok` 與無違規列。確認檔案權限、帳目、歷史、收據、Session、撤權狀態與離線操作重播不重複記帳，再切回服務。Compose 還原時先將驗證過的快照置於新的空 volume，確認 `/data/otter.sqlite` 屬於 `node`，再啟動 app。

## Cloudflare Workers

只在本機驗證：安裝 npm dependencies 後執行 `npm run dev:worker`，或執行 `npm run deploy:worker:dry-run` 檢查打包。兩者都不部署，不需雲端憑證。`cf dev` 在本機模擬 SQLite-backed Durable Objects 與 R2，勿啟用 remote bindings。線上架構不需常駐 Node.js、Docker、PostgreSQL 或 D1。

- Workers Static Assets 提供 `apps/web/dist`；`/share/:token`、`/device` 導向 SPA。Hono 處理 `/api`、`/api/*` 與 `/mcp`，未知 API 不應回傳 SPA。
- `ACCOUNTS` 的全域 `AccountRegistry` 管理身分、憑證、名稱保留及索引。每個群組有一個 `TRIPS` 的 `TripLedger`，負責帳本、權限、分享有效性、歷史與收據參照。索引只供查找，不授予權限。
  - 跨物件操作不是單一交易。清單延遲或名稱暫時被占用時，先查 Ledger 與 alarm；alarm 會補送版本化索引事件，並向 Ledger 核對逾期的名稱保留。不要手動釋放名稱或重建帳本。
- `RECEIPTS` 只透過授權 API 存取私有 R2。上傳失敗時核對目前版本，只補傳收據。未引用的物件保留 31 天後才可由 alarm 清理，不能用 bucket 到期規則提前刪除。保留期不是備份。

### 手動部署與移除

從 repository root 執行 `npm ci`。`cf` [不沿用 Wrangler 的登入狀態](https://developers.cloudflare.com/cf/get-started/)。首次使用時執行 `npx --no-install cf auth login`，再用 `npx --no-install cf auth whoami` 核對帳號。

首次設定時，在 repository root 複製 [`.env.production.example`](../.env.production.example)，再編輯 `.env.production`。若已有設定檔，直接編輯，不要覆蓋。

```bash
cp -n .env.production.example .env.production
chmod 600 .env.production
```

- `CLOUDFLARE_ACCOUNT_ID`：指定既有 `otter` bucket 所屬的帳號，不會授予權限。部署與移除使用同一個 ID。若 shell 與檔案的 ID 不同，指令會停止。未填時由 shell 或 `cf` 選擇帳號。
- `OTTER_WORKER_DOMAIN`：指定 [Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) 時，在根目錄的 `.env.production` 加入一行，例如 `OTTER_WORKER_DOMAIN=otter.example.com`。只填一個 DNS hostname，不含 scheme、port、路徑或萬用字元。正式部署會綁定該網域、關閉 `workers.dev` 與 Preview URLs，並將 WebAuthn 和 MCP 的 `PASSKEY_ORIGIN` 設為 `https://otter.example.com`。部署本站時使用 `otter.narumi.dev`。後續手動部署也須保留相同設定，避免變更公開入口。
  - 留空時不宣告 Custom Domain。單獨設定 `PASSKEY_ORIGIN` 不會綁定網域。`cf dev` 不使用此正式網域設定。
- `PASSKEY_ORIGIN`：選填。填入不含路徑的 HTTPS origin。若已指定 `OTTER_WORKER_DOMAIN`，兩者必須一致。兩者都留空時，Worker 使用每次請求網址的 origin，不採用 `X-Forwarded-Host` 或 `X-Forwarded-Proto`。只在 dashboard 設定的明文變數可能被 `cf deploy` 移除。Worker 固定使用 `COOKIE_SECURE=true`。
- `ENCRYPTION_KEY`：選填的 [AI 連線金鑰](ai-settings.md#encryption-key)，必須是 64 個十六進位字元。非空值會設定或覆寫同名 Worker Secret。已在 Cloudflare 設定時可省略或留空。不要為已使用的站台重新產生金鑰。
- 手動部署腳本只從該檔案讀取 `OTTER_WORKER_DOMAIN`、`PASSKEY_ORIGIN` 和 `ENCRYPTION_KEY`，不沿用 shell 中的同名變數，也不會上傳整份檔案。沒有 `.env.production` 時可照常部署。

先用 `npm run deploy:worker:dry-run` 核對打包結果。此指令會讀取同一份檔案，但不會上傳。

完成下方驗收並取得授權後，才執行下列指令：

- `just deploy`：確認後建置共用 packages 和 Web，執行 `cf deploy --no-provision --mode production`，發布 `otter` Worker 與靜態資源。使用既有的私有 R2 bucket `otter`，不自動建立 bucket。
- `just undeploy`：確認後刪除 `otter` Worker，**不是暫停服務或回退版本**。Durable Objects 中的帳號、帳本與歷史可能永久遺失。先停寫並驗證備份可還原。此指令不刪除 R2 bucket 或其中的收據，但保留圖片不等於保留帳本。

### 管理者交接與回復

每個 API 請求先到 Registry。列出群組會對每個候選 Ledger 各查一次最新權限與摘要；讀一個群組通常經過兩個 DO，寫入還需要索引確認。此設計不適合直接假設為低用量：載入帳本及保留修改歷史會讀取整份明細。以本機 10,000 筆支出的 fixture 為例，新增一筆約讀取 95 萬列、寫入 21 列（兩個 DO 的 SQL cursor 統計，不含 KV 和初始化）。這是本機負載參考，不是帳單或正式平台容量保證。自架 SQLite 的同步查詢也會暫停其他請求；大型或高併發服務應先測量，必要時選 PostgreSQL。

1. 本機驗收通過後，僅限獲授權的 Cloudflare 帳號與網域管理者在**獨立測試資源**演練。指定不同的 Worker、DO namespaces、私有測試 R2、可信 HTTPS origin 及測試金鑰。不得沿用正式 bindings。正式設定的 `RECEIPTS` 指向既有 bucket `otter`；先確認帳號、用途與非公開存取，不可寫入測試資料。
2. 升級時保留 Worker 名稱、DO class 名稱與儲存類型。`worker.exports` [取代 Wrangler 的 `migrations` 清單](https://developers.cloudflare.com/cf/wrangler/reference/#convert-durable-object-migrations)，原 `v1` 的 `AccountRegistry` 與 `TripLedger` 都使用 `sqlite`。分別驗證 class 變更與每個物件的 SQLite schema 升級、重跑及重啟。不要對 DO 執行 Node 的 `npm run migrate`。
3. 備份及復原前先停寫、暫停物件清理，對齊 Registry、所有 Ledger、待送事件與 R2 的備份時間。單一 DO 的[時間點復原](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)不是全站快照。先在隔離環境重建索引，核對刪除版本、撤權、離線去重和每筆收據對應的 R2 物件，再恢復寫入與清理。
4. **實機 Passkey、雲端回復與實際費用尚未驗證。** 管理者須測試登入、記帳、大型匯入與外部 provider，量測 CPU、DO 讀寫及 R2 用量，依 [Workers 計價](https://developers.cloudflare.com/workers/platform/pricing/)、[DO 計價](https://developers.cloudflare.com/durable-objects/platform/pricing/)及[平台限制](https://developers.cloudflare.com/durable-objects/platform/limits/)確認方案。未通過不得正式啟用；發布須另行核准，不影響自架發行。

## 環境變數

| 變數 | 用途 |
| --- | --- |
| `DATABASE_URL` | Node 使用 `postgres://`、`postgresql://` 或 `sqlite:///絕對路徑`。僅預設 PostgreSQL Compose 在未設定時由 `POSTGRES_PASSWORD` 組成 URL。Worker 使用 bindings。 |
| `ENCRYPTION_KEY` | Optional 32-byte key encoded as exactly 64 hexadecimal characters for AI provider credential encryption. Uppercase and lowercase letters are accepted; Base64, prefixes, and whitespace are not. An absent or invalid key disables new AI connections, not the application. Keep the same key across restarts. See [AI settings](ai-settings.md). |
| `POSTGRES_PASSWORD` | 內建 PostgreSQL 密碼；正式環境必須明確設定。 |
| `OTTER_WORKER_DOMAIN` | 僅供 Worker 正式部署。宣告一個 Custom Domain，並由 hostname 設定 HTTPS `PASSKEY_ORIGIN`。見[手動部署與移除](#手動部署與移除)。 |
| `PASSKEY_ORIGIN` | WebAuthn 與 MCP 的可信任公開 origin，只能包含 scheme、hostname 與選填 port。除 `localhost` 外必須使用 HTTPS。未設定 origin 時，Worker 的 WebAuthn 和各後端的 MCP 使用 API request URL 的 origin，不信任 forwarded headers。 |
| `PASSKEY_TRUST_PROXY` | 信任 reverse proxy 提供的 client IP，供 Passkey request rate limiting 使用。預設 `false`。 |
| `DEVICE_AUTH_TRUST_PROXY` | 信任 reverse proxy 提供的 client IP，供 device authorization rate limiting 使用。預設 `false`。 |
| `PASSWORD_AUTH_TRUST_PROXY` | 信任 reverse proxy 提供的 client IP，供密碼註冊及登入 rate limiting 使用。預設 `false`。 |
| `COOKIE_SECURE` | Production 預設為 secure。只在可信任的 HTTP 測試環境設為 `false`。 |
| `PORT` | Node production app port，預設 `17463`。 |
| `OTTER_PORT` | 僅設定 SQLite Compose 的 host port，預設 `17463`。 |

除了 `.env.example` 和 `.env.production.example` 這兩份範本，不要提交 `.env*`。也不要提交 `.dev.vars`、資料庫、WAL／SHM、dumps、`.cloudflare/`、`.wrangler/` 狀態、收據或 credentials。`.env.example` 只包含本機開發預設值。下列編號 migrations 均指 PostgreSQL。

## AI account connections (migrations 025 and 026)

Apply `025_user_ai_settings.sql` and `026_user_ai_credentials.sql` before deploying the AI account backend. No model requests are made. API-key login saves a key locally; it does not verify the key with the provider. Pending logins expire after 10 minutes. A restart or eviction of `AccountRegistry` can interrupt them. Run one self-hosted API instance. See [AI settings](ai-settings.md) for the login API, provider restrictions, key generation, and cancellation.

For a new installation, generate `ENCRYPTION_KEY` once with `openssl rand -hex 32`, save it in protected durable storage, and supply the same 64-character hex value at every deployment. Compose forwards this optional host variable. Do not generate a key during startup. There is no plaintext or temporary-key fallback. For [GitHub Deploy](#github-deploy-workflow), set the optional `ENCRYPTION_KEY` in the GitHub `production` environment. Deploy sends it to Cloudflare as a Worker Secret. If GitHub supplies no value, Deploy keeps the existing Worker Secret. Without a key on the Worker, Otter cannot add AI connections.

If an existing installation uses Base64, convert the same 32 key bytes to hex before deploying this version. Keep existing hex keys unchanged. This changes only the encoding, not the key or stored credentials. For rollback to the previous API, encode the same bytes as Base64 again. See [Upgrade from Base64](ai-settings.md#upgrade-from-base64).

Back up the key separately from application data and test a restore with the matching key. Losing or replacing the key prevents decryption of existing credentials. Do not rotate it without a controlled re-encryption procedure or an explicit decision to remove connections and require login again. On rollback, retain the additive tables and durable key, stop new logins, and deploy the previous API/Web pair. Do not run old and new API instances together. Disconnect deletes Otter's copy but does not revoke the provider's token. No cookie format changes are required. Use HTTPS and preserve the public Host header through the reverse proxy; forwarded host headers are not trusted for AI mutations.

## Streamable HTTP MCP

API 新增 `/mcp`，供支援 Streamable HTTP 的 client 使用。Reverse proxy 必須將此路徑送至 API 並保留 Authorization 與 MCP protocol headers，不可套用 SPA fallback 或快取。正式環境使用 HTTPS；每個請求都需要有效的 Otter Bearer token，不接受 cookie 或分享憑證。不新增環境變數、資料庫 migration 或 cookie 行為。工具權限、Origin 限制、client 設定及回復方式見 [MCP 文件](mcp.md)。

## Offline expense operations (migration 020)

Before shipping the Web queue, back up PostgreSQL and deploy the additive `020_expense_operations.sql` schema and API first. `POST /api/trips/:tripId/expenses` remains compatible without `Idempotency-Key`. With a UUID key, the server checks membership and archive state on every attempt, serializes same-trip writes, and stores `(trip, user, operation ID, SHA-256 request body, expense ID)` with the expense and revision in one transaction. A same-body replay returns the latest trip payload (HTTP 200 even if the expense was later deleted); a different body returns 409. The optional `X-Otter-Queue-User` header prevents a pending draft from another logged-in account being submitted. No session, share token, receipt image, or password is stored in IndexedDB. Public share guests cannot queue. No cookie or environment change is needed.

Do not prune operation rows while offline clients might retry: they live until the trip is deleted. Offline drafts remain only in browser storage and are lost if site data is cleared or the browser evicts them; there is no offline cold start. Exchange rates are set at **sync time**, not draft creation. Failed authorization or conflict leaves local data for manual resolution. On rollback, disable new queueing and automatic sync first, but retain client drafts and API deduplication for recovery; never remove operation receipts while any client could replay. Before dropping the table, inventory pending clients and applied operation IDs, and restore a database backup if necessary. Test migration and API before exposing the Web update.

## Expense quote snapshot rollout (migration 019)

1. Stop older API/CLI writers; take a full PostgreSQL backup (`pg_dump -Fc`) and verify its restore into an isolated database. A product JSON backup alone does not contain revision history.
2. Run `npm run migrate` with the production `DATABASE_URL` before deploying the new API and Web together. Migration 019 adds a nullable JSONB column and initially estimates current expenses and past revisions using fixed rates. Migration 021 replaces these **legacy estimates** with the trip's saved custom rate where available for pre-019 expense/revision rows. If custom rates changed between migrations, their earlier values cannot be reconstructed; compare against the pre-upgrade PostgreSQL backup and reconcile balances before continuing. Migration 021 aborts atomically with the trip and expense IDs if a recovered custom rate would exceed the safe conversion range; reconcile the rate or amount against the backup before retrying. Expenses with post-019 revisions retain their latest recorded legacy rate so live data stays aligned with history. Historical bank quotes and historic base-currency changes cannot be reconstructed. Check `SELECT count(*) FROM expenses WHERE exchange_rate->>'source' = 'legacy'` and revision snapshot counts; keep the full backup.
3. Upgrade API/Web and CLI clients; verify new foreign-currency expenses contain `exchangeRate`, versions and v2 JSON exports preserve it, and old expenses show `legacy`. Old writers can still insert NULL (readers show an estimated legacy quote), but stop mixed-version writes to avoid silently recording unpriced expenses. Settlement payments remain floating. Changing the base currency uses current rates to bridge old snapshots without mutating their original base currency.
4. To roll back the feature, stop writes and restore the prior reader/writer pair temporarily; **do not drop** the new column or rewrite its data. Older writers accept the additive schema but cannot maintain new snapshots. Before allowing writes again, approve a forward migration/compatibility plan. Restore a full PostgreSQL backup only after explicitly accepting loss of subsequent writes, or reconcile them first.

## 帳號角色

- 新站台：先限制外部存取，確認第一個帳號為指定的管理員，並設定是否開放註冊，再開放外部存取。系統依帳號建立順序分配角色，不依 Username 判斷。
- 既有站台：PostgreSQL 的 `030_user_roles.sql`、SQLite 與 Worker `AccountRegistry` 的 `003_user_roles.sql` 會新增 `users.role`。
  - 排除分享連結的訪客後，依 `created_at`、`id` 升冪選出第一個帳號，設為 `admin`。其他帳號與訪客均為 `user`。
  - 升級期間暫停註冊，避免舊版 API 在遷移後建立帳號。既有 session 和群組權限不變。

## 公開註冊

- PostgreSQL 的 `031_site_settings.sql`、SQLite 與 Worker `AccountRegistry` 的 `004_site_settings.sql` 新增 `site_settings`。新站台及升級的站台預設開放註冊。設定存於資料庫，重新啟動後保留。
- Node 部署先執行 `npm run migrate`。Worker 由 `AccountRegistry` 自動遷移。所有 API 執行個體都更新後，再部署 Web。
- 若不開放註冊，請管理員在「帳號選單 → 網站管理 → 網站設定」關閉「允許公開註冊」。用未登入的瀏覽器確認登入頁不再顯示「建立帳號」。
- 舊版 API 不會檢查此設定。混用版本或回復舊版前，請先在入口限制註冊要求。保留資料表，待所有 API 更新並驗證設定後再解除限制。

## Password auth rate limiting

Node 的密碼註冊與登入使用 60 秒的 in-memory fixed window。每個 client 的註冊上限為 5 次、登入上限為 10 次；單一 process 的全域上限分別為 30 次與 120 次。超限時 API 回傳 `429` 與 `Retry-After`。格式錯誤的要求也會計數，避免繞過限制後消耗驗證資源。

Node 的 limiter state 會在 process restart 後重置，且不會在多個 app instances 之間共享。目前單一 Compose app service 適用此設計；若改成多 instance 部署，需先改用共享 rate-limit store。Worker 將限流狀態保存在 `AccountRegistry` 的持久儲存。

## Passkey 與 proxy

Passkey 會驗證 WebAuthn relying party 與瀏覽器 origin。Relying party ID 使用該 origin 的 hostname。未設定 `PASSKEY_ORIGIN` 時，Worker 依請求網址判斷，Node 則沿用 `X-Forwarded-Host`、`X-Forwarded-Proto` 或 `Host`。`workers.dev` 和自訂網域不共用 Passkey。變更網域後，舊 Passkey 不會在新的 relying party 生效；使用者須以密碼（若有）登入並重新新增。只有 Passkey 的帳號沒有密碼可回復登入；變更網域前須先協助這些使用者移轉或提供帳號回復方案。

只有在可信任的 reverse proxy 會覆寫 `X-Forwarded-For` 或 `X-Real-IP`，且 app port 無法由外部直接存取時，才可啟用 `PASSKEY_TRUST_PROXY`、`DEVICE_AUTH_TRUST_PROXY` 或 `PASSWORD_AUTH_TRUST_PROXY`。否則 client 可偽造 headers 繞過限流。

## Migration 相容性

- `011_username_auth.sql` 將 `users.email` 改名為 `users.username`，保留既有帳號值、密碼、sessions 與群組關聯。既有使用者可用原 Email 作為 Username 登入。
- `012_passkeys.sql` 新增 Passkey credentials 與短效 challenges，不修改既有帳號、密碼或 sessions。
- `015_passkey_signup.sql` 允許 `users.password_hash` 為 NULL（僅 Passkey 帳號），新增五分鐘有效的 pending signup challenge table；在驗證完成或過期前保留該 Username，阻止密碼註冊或修改 Username 搶先使用。持有 challenge ID 的瀏覽器可在取消 Passkey 提示後重試，或將同一 challenge ID 隨密碼註冊要求送出，在同一 transaction 內解除自己的保留並建立密碼帳號；其他人不能用不同 ID 解除保留。驗證成功才以同一 transaction 建立 user、Passkey 與 session；原有帳號及密碼不變。無密碼帳號不可刪除最後一組 Passkey。

## 可編輯分享連結

`016_edit_share_links.sql` 為既有唯讀連結補上 `readonly` 權限，並加入兩種可編輯模式；不修改 session cookie、Bearer token 或環境變數。登入後編輯連結需要一般瀏覽器 session，成功加入後會建立長期協作者關係；撤銷連結不會移除既有成員。免登入編輯連結使用每個群組專用的高熵 token，僅在同群組 API 的 `X-Otter-Share-Token` header 驗證，不能取得帳號權限或修改擁有者設定。以 token hash 驗證連結；migration 029 起另保存新連結的原始 token 供擁有者取回。資料庫及備份須視為機密，不在 cookie 或本機儲存連結憑證。請用 HTTPS 發送連結；撤銷連結會刪除對應的無密碼客體帳號與編輯權限，資料庫過期時間同樣在每次請求檢查。已瀏覽或下載的資料無法因撤銷而收回。

## 支出歷史切換與回復

`014_expense_revisions.sql` 是 additive migration，但新 API 的 If-Match 前置條件是 breaking change。每筆現存支出建立 version 1 baseline，操作者標為未知的系統起始快照；既有金額、分帳、收據與付款不改寫。歷史隨群組刪除，不隨單筆支出刪除，保存期與群組一致。

`018_expense_version_restore.sql` 僅擴充 `expense_revisions` 的 action／source CHECK constraints，不更動現有支出、收據、付款或歷史列。須先套用 migration 再部署可寫入 `version_restore` 的 API／Web；舊讀取端若使用嚴格 revision guards，須同步升級以辨識 `restored` 與 `version_restore`。新還原功能要求與 PATCH 相同的 `If-Match`，已刪支出使用最新刪除版號；不提供無條件寫入。舊收據圖片無法還原：現有支出保留目前圖片，已刪支出不帶收據。部署驗證應涵蓋已刪支出連續版號、舊資料可讀、支付紀錄不變及衝突回傳 412。若已接受新 action／source 的寫入，停止寫入並向前修復，不要退回無法辨識新歷史的舊 API 或直接 DROP constraint／歷史資料。

### 合併／部署前置條件

本功能以 PR 交付，尚未部署 production、發佈 npm package 或觸發 release workflow。交接由 repository maintainer `narumiruna` 負責；production 資料量、磁碟餘裕、維護窗口與外部 API client 清單仍須於切換前確認。

1. 在 production 副本測量 migration、snapshot 查詢時間與所需空間，確認可接受的停止寫入窗口。單群組寫入會序列化；目前 snapshot 比對會讀取該群組所有支出，大群組須特別驗證延遲。
2. 協調自架站的維護窗口，確保舊 writer 已停止、DB 備份可還原，再升級 PostgreSQL 版。CLI 可用版本、Web reload 與 API 切換須排定順序。GitHub Deploy 不會更新自架站。
3. 先停止所有連到同 DB 的舊 API／其他 writer，保留 PostgreSQL 運行，取得完整 DB backup。不可只用產品 JSON 備份代替，也不可讓新舊 server 混合寫入。
4. 在停止寫入期間執行 `npm run migrate`，驗證 baseline 筆數與目前支出筆數相同、version 均為 1、分帳與收據未變。再啟動新版 API／Web，升級 CLI／外部 clients 並重新載入瀏覽器。
5. 抽查 owner／editor 可讀、非成員與公開分享不可讀歷史；以同一 version 送兩次不同修改，第二次須為 412 且無副作用。確認成功後恢復一般寫入。

無 If-Match 的舊 client 收到 428，不能啟用無條件寫入作為相容性 fallback。CLI 改用 `--version`，詳見[CLI 文件](cli.md)。此功能不新增環境變數，不變更 cookie、安全連線或 session／Bearer 政策。

### 備份與回復

使用 PostgreSQL client 的 `pg_dump --format=custom` 備份完整 DB，檔案置於 repository 外、限制存取並加密保存。回復演練只可使用新建的隔離 DB；先由操作者核對 host 與 database name，絕不可把下列 recovery URL 指向 production 或現有使用者資料。

以下範例適用於 PostgreSQL 17、預設 `public` schema 及 migrations 027–030。只還原可信來源的備份。使用空白隔離 DB，在驗證完成前不要開放其他使用者連線。`pg_restore` 清空搜尋路徑後，migration 027 的 `valid_exchange_rate_bridge` 會找不到 `valid_saved_exchange_rate`。先還原結構，再只為還原庫的該函式暫設搜尋路徑。還原結束即重設，原始服務不需變更。

```bash
set -eu
umask 077
pg_dump --format=custom --file="$BACKUP_PATH" "$DATABASE_URL"
pg_restore --dbname="$RECOVERY_DATABASE_URL" --section=pre-data --exit-on-error "$BACKUP_PATH"
psql -X -v ON_ERROR_STOP=1 --dbname="$RECOVERY_DATABASE_URL" \
  -c 'ALTER FUNCTION public.valid_exchange_rate_bridge(jsonb,text,text) SET search_path = pg_catalog, public'
pg_restore --dbname="$RECOVERY_DATABASE_URL" --section=data --exit-on-error "$BACKUP_PATH"
pg_restore --dbname="$RECOVERY_DATABASE_URL" --section=post-data --exit-on-error "$BACKUP_PATH"
psql -X -v ON_ERROR_STOP=1 --dbname="$RECOVERY_DATABASE_URL" \
  -c 'ALTER FUNCTION public.valid_exchange_rate_bridge(jsonb,text,text) RESET search_path'
```

任何步驟失敗都應停止，保留來源並從另一個空白隔離 DB 重試。驗證 expenses、expense_participants、receipt_attachments、settlement_payments、expense_revisions 與 trips 的排序後資料指紋一致，並確認 migration 重跑為零、API 能讀取目前資料與刪除歷史。演練後依備份政策清除臨時檔案；不得提交 dumps。

Migration 中途失敗由 runner transaction rollback。新版若已接受寫入，先停止寫入並向前修復，保留目前帳目與歷史；不要退回不記錄 revision 的舊 writer。只有確定沒有切換後新資料，或已核准資料損失／完成資料銜接，才可回復切換前的完整 DB backup。不要以 DROP 歷史表作為一般 rollback。

### 本機驗證紀錄（2026-09-21）

- Disposable PostgreSQL 17，013 → 014：10,000 筆支出、20,000 筆分帳；migration 2,295 ms，history table 與索引合計 9,322,496 bytes（約 8.9 MiB）。支出、分帳、收據與付款的資料指紋不變；migration 重跑零筆。
- 實際 `pg_dump`／`pg_restore` 到另一個隔離 DB：26 筆目前支出、34 筆 revisions（含 2 筆刪除）、3 筆付款；六個上述資料集合的指紋一致，回復後 `npm run migrate` 顯示 `No pending migrations`，實際 API 的 versioned trip 與刪除歷史讀取均為 200 且通過 contracts guards。
- 以上是本機合成／E2E 資料，不是 production 容量或回復時間保證；production 切換前仍須執行副本演練。

## GitHub Deploy workflow

[Deploy](../.github/workflows/deploy.yml) 在 GitHub-hosted runner 上發布 `otter` Worker 和 Web 靜態資源，正式入口為 `https://otter.narumi.dev`。不使用 Docker、資料庫連線或 self-hosted runner。**切換網域不會停止舊站，也不會搬移資料。**

### 發布前設定

1. 在同一個 Cloudflare 帳號確認 `narumi.dev` zone 已啟用、`otter` R2 bucket 已存在且不公開，並核對 Worker 及兩個 DO namespaces。保留原 DNS 和 Tunnel 設定供回復。已有 CNAME 的 hostname 無法直接綁定 Custom Domain。
2. 先在 GitHub 設定 `production` environment。只允許 `main` 與 `@narumitw/otter-web@*` tags，限制可建立與更新這些 refs 的人，設定必要審核者。若無法保護 environment，切換前不要提供發布憑證。檢查有無排隊中的舊部署。只停止舊站不能阻止舊作業重啟 Compose。
3. 在該 environment 設定 `CLOUDFLARE_ACCOUNT_ID`（32 位十六進位）與 `CLOUDFLARE_API_TOKEN` secrets。不要設為所有 jobs 都可讀取的 repository secrets。依 [Cloudflare 權限](https://developers.cloudflare.com/workers/authorization/workers/) 限制帳號與 zone；需要發布 Worker 的權限，變更網域另需 `narumi.dev` 的 `Workers Routes Write`。若尚未建立 Worker，先確認有建立權限。
4. 若使用 AI，在 GitHub 的 `production` environment 設定選填的 `ENCRYPTION_KEY`（[64 個十六進位字元](ai-settings.md#encryption-key)）。不必再到 Cloudflare 手動設定。
   - 新站使用專用金鑰。若 Worker 已有 AI 連線，必須使用原本的金鑰；更換金鑰不會重新加密既有憑證。
   - 發布前先檢查同名的 repository 和 organization secrets。若 environment 未設定，GitHub 可能提供舊站的同名金鑰，覆寫 Worker Secret。請先在 `production` 指定正確的值。

### 首次切換：全新開站

1. 完成[隔離演練與驗收](#管理者交接與回復)，記錄核准的 commit 和維護窗口。確認正式 Worker 的帳號、帳本和收據儲存區均為全新或空白。若有舊資料或用途不明，停止切換，不可清空或覆寫。後續更新不要求空站。
2. **在公開新站前限制註冊。** 第一個完成註冊的人會成為管理員。可先用 Cloudflare WAF 限制該 hostname 只有站主能送出非 GET 請求，同時允許下列唯讀檢查。先在隔離資源驗證密碼與 Passkey 註冊都受限，且沒有其他可註冊的公開入口。無法確保時不要發布。
3. 通知使用者處理舊站的離線草稿。由站主親自停止 self-hosted runner 上的 Otter，保留舊資料、備份與回復途徑。網域管理者確認停寫後，處理衝突的 CNAME／Tunnel。停止容器不會移除 DNS。
4. 在 Actions → Deploy 選 `main`，手動啟動並核對 commit 後放行。Cloudflare 會建立 DNS 記錄和 HTTPS 憑證。核對部署結果及下列檢查，再由站主親自在正式網址註冊。確認角色為 `admin`、群組清單為空，設定公開註冊政策後才解除臨時限制。
5. 舊帳號、Passkey、分享連結、收據及帳本不會轉入。使用者須重新註冊、設定 Passkey，並按需重新授權 CLI 和 MCP。不要為了排除登入問題而直接清除尚有離線草稿的網站資料。

### 日常發布與檢查

- Push `@narumitw/otter-web@*` tag 會使用該 commit 的 workflow。只有含新版 Deploy 的 commit 才會發布到 Cloudflare；亦可從 `main` 手動執行。一般 `main` push、刪除 tag 或其他 package tag 不會發布。[Changesets Release](releasing.md) 用 `PAT_TOKEN` 推送 tag；`GITHUB_TOKEN` 建立的 tag 不會觸發另一個 workflow。
  - 切換前的 Web tag 可能觸發舊 workflow，無須經過 `production` 核准就能在 self-hosted runner 重啟 Compose。在管理者確認舊部署無法執行前，不得[補推歷史 Web tag](releasing.md#historical-tag-recovery) 或重跑舊作業。
- Deploy 在 Node.js 26 執行 `npm ci` 並建置共用套件與 Web，再於 `apps/api` 用專案內的 `cf build --mode production` 和 `cf deploy --prebuilt --dry-run --no-provision` 檢查。只有最後的 `cf deploy --prebuilt --no-provision` 上傳步驟取得 Cloudflare 憑證，使用同一份 Build Output。保留 Worker、DO 與 R2，不重新初始化帳號或執行 Node migrations。
  - 只有上傳步驟會讀取 `ENCRYPTION_KEY`。非空值須通過格式檢查，否則停止發布。Deploy 透過 `--secrets-file` 將金鑰和該版本一起上傳，上傳成功或失敗都會刪除暫存檔。若 GitHub 未提供值，則保留現有 Worker Secret，不會刪除或重設金鑰。
- 在 Actions log 核對 commit SHA、Worker version ID 和部署標記 `otter-<run_id>-<run_attempt>`。`scripts/smoke-worker.ts` 不帶登入憑證，只送出 HTTPS GET，不跟隨重新導向。最多檢查 6 次，每次共用 10 秒期限，間隔 5 秒。
  - `/api/config` 必須是正式設定的 JSON，`devLoginCredentials` 為 `null`，且 `X-Otter-Deployment` 與本次標記相同。這個 header 來自 [Worker version metadata](https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/)，不適用於未加標記的手動 `just deploy`。
  - `/`、`/device` 須提供 Otter SPA；`/api/not-found` 須回傳 JSON 404；`/mcp` 須回傳 401 和 Bearer challenge。不得用會建立帳號或上傳收據的測試檢查正式站。

### 失敗與回復

部署或檢查失敗不代表未上傳。先暫停發布，核對線上 Worker version、網域、DNS、憑證和新寫入，不要盲目重跑。若確認新站尚未接受寫入，網域管理者可還原舊路由，由站主視需要手動重啟舊站，確認只有一個可寫站台。已有寫入或狀態不明時，先停寫並保留兩邊資料，優先修正新站。只有 schema 相容時才回退 Worker 版本；程式回退不會還原 DO、R2 或 DNS。不要用 `just undeploy` 或刪除 volume 回退。

每次演練及切換保留以下紀錄，不填寫密鑰、憑證或使用者資料：

| 項目 | 紀錄內容 |
| --- | --- |
| 版本與資源 | commit、部署標記、新舊 Worker version、hostname、DO 與私有 R2 對應 |
| 首次開站 | 空站確認、臨時註冊限制、舊站停寫時間、首位管理員及註冊政策確認 |
| 驗收與放行 | 維護窗口、唯讀檢查、隔離演練結果、放行時間或停止原因 |
| 回復 | 原路由、備份是否可還原、有無新寫入、回復結果與唯一可寫站台 |
