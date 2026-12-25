# @narumitw/otter-visa-exchange-rates

## 0.2.2

### Patch Changes

- [#169](https://github.com/narumiruna/otter/pull/169) [`0d834b5`](https://github.com/narumiruna/otter/commit/0d834b5401ea7670b89062f81354caace2785e9e) Thanks [@narumiruna](https://github.com/narumiruna)! - Support a standalone SQLite file or Cloudflare Workers with Durable Objects and private R2 receipts. Keep PostgreSQL as the default self-hosted database.

## 0.2.1

### Patch Changes

- 61b8ca6: Restore release tag publishing and release all workspace packages with a patch version.

## 0.2.0

### Minor Changes

- 109b3ce: Add a server-side Visa calculator client for dated card exchange rates, amounts, and bank fees.

### Patch Changes

- a97eea8: Add optional Visa-based settlements in a user-selected currency. Save dated source-to-target rates for all expenses, round in the selected currency, preserve original amounts and base-currency snapshots, and support history and backups. Keep the option off by default.
