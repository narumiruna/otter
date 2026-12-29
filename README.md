# otter

旅行與朋友聚會用的共同記帳工具。記錄支出、拆分費用，並算出簡單的結清方式。

## 快速開始

預設使用 PostgreSQL。建議使用 Node.js 26（與 CI 相同），另需 npm 與 Docker Compose。

```bash
npm install
npm run dev
```

開啟 <http://localhost:17463>，註冊帳號後即可建立第一個支出群組。

## 選擇部署方式

| 方式 | 從 repository root 啟動 | 資料與收據 |
| --- | --- | --- |
| PostgreSQL 自架（預設） | `docker compose up --build` | 內建或[外部 PostgreSQL](docs/deployment.md#docker-compose) |
| SQLite 自架 | `docker compose -p otter-sqlite -f compose.sqlite.yaml up --build` | 單一 app、本機持久磁碟；也可[直接用 Node.js 26](docs/deployment.md#sqlite-自架) |
| Cloudflare 本機模擬 | 安裝 npm dependencies 後執行 `npm run dev:worker` | `cf dev` 模擬 Durable Objects 與私有 R2；尚未驗證正式環境 |

本站的 [GitHub Deploy](docs/deployment.md#github-deploy-workflow) 將 Web 與 API 一起發布到 Cloudflare Workers，目標網址為 `https://otter.narumi.dev`。首次切換採全新開站，不匯入自架資料。切換前須完成隔離演練及上線核准。

兩種自架方式使用相同 Docker image，不需要 Cloudflare。每個部署都有自己的 origin、帳號、憑證與帳本，不會自動搬移或同步資料。兩份 Compose 預設使用相同 port，請擇一啟動。並行部署、備份與回復見[部署文件](docs/deployment.md)。

## 文件

- [功能與使用限制](docs/product.md)
- [本機開發與架構](docs/development.md)
- [部署與安全設定](docs/deployment.md)
- [CLI](docs/cli.md)
- [Streamable HTTP MCP](docs/mcp.md)
- [版本與發佈](docs/releasing.md)
- [完整文件索引](docs/README.md)

專案方向見 [GOAL.md](GOAL.md)，歷史進度見 [docs/progress-log.md](docs/progress-log.md)。

## License

[AGPL-3.0-only](LICENSE)
