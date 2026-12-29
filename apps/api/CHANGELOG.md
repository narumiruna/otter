# @narumitw/otter-api

## 0.6.1

### Patch Changes

- [#176](https://github.com/narumiruna/otter/pull/176) [`c4ef9fa`](https://github.com/narumiruna/otter/commit/c4ef9fa1e370acf3adf5ee329e78c91ab3648012) Thanks [@narumiruna](https://github.com/narumiruna)! - Support a single custom domain for Worker deployments and verify the active deployment at that domain.

## 0.6.0

### Minor Changes

- [#174](https://github.com/narumiruna/otter/pull/174) [`c53c334`](https://github.com/narumiruna/otter/commit/c53c33490608d785c843086116e12862f20a594b) Thanks [@narumiruna](https://github.com/narumiruna)! - Add a site administration area where administrators can close or reopen public registration and view all registered users.

- [#171](https://github.com/narumiruna/otter/pull/171) [`c73cabb`](https://github.com/narumiruna/otter/commit/c73cabb6a9ed48421397139371d06043a1f14014) Thanks [@narumiruna](https://github.com/narumiruna)! - Assign the admin role to the first account and the user role to later accounts. Show each user their role in the account menu.

- [#173](https://github.com/narumiruna/otter/pull/173) [`334a5cd`](https://github.com/narumiruna/otter/commit/334a5cdff5eb101301f73994e5a7f4ef1d3f5c7b) Thanks [@narumiruna](https://github.com/narumiruna)! - Let administrators search, filter, and page through registered users in a read-only directory.

### Patch Changes

- Updated dependencies [[`c53c334`](https://github.com/narumiruna/otter/commit/c53c33490608d785c843086116e12862f20a594b), [`c73cabb`](https://github.com/narumiruna/otter/commit/c73cabb6a9ed48421397139371d06043a1f14014), [`334a5cd`](https://github.com/narumiruna/otter/commit/334a5cdff5eb101301f73994e5a7f4ef1d3f5c7b)]:
  - @narumitw/otter-contracts@0.5.0

## 0.5.0

### Minor Changes

- [#169](https://github.com/narumiruna/otter/pull/169) [`0d834b5`](https://github.com/narumiruna/otter/commit/0d834b5401ea7670b89062f81354caace2785e9e) Thanks [@narumiruna](https://github.com/narumiruna)! - Support a standalone SQLite file or Cloudflare Workers with Durable Objects and private R2 receipts. Keep PostgreSQL as the default self-hosted database.

### Patch Changes

- Updated dependencies [[`0d834b5`](https://github.com/narumiruna/otter/commit/0d834b5401ea7670b89062f81354caace2785e9e)]:
  - @narumitw/otter-visa-exchange-rates@0.2.2

## 0.4.2

### Patch Changes

- 5e50bed: Enable expense-date Visa settlements for new groups and remove the browser manual-rate panel.
  
  When settlement and base currencies match, reuse saved conversions without a separate Visa request. Preserve historical snapshots, backup compatibility, and selected-currency payment rules.
- Updated dependencies [5e50bed]
  - @narumitw/otter-core@0.4.2
  - @narumitw/otter-contracts@0.4.2

## 0.4.1

### Patch Changes

- 81406ec: Simplify expense calculations, CSV participant lookup, group creation, passkey persistence, trip settings, participant merge cleanup, and timestamp conversion without changing existing behavior.
- Updated dependencies [81406ec]
  - @narumitw/otter-core@0.4.1
  - @narumitw/otter-contracts@0.4.1

## 0.4.0

### Minor Changes

- d0aaab5: Use Visa as the only automatic exchange-rate source. Save dated base-currency, payment, and bridge snapshots without bank or fixed-rate fallback. Keep historical snapshots and the bank-rate workspace. Export complete version 3 backups and retain old backup readers.
  
  Deploy compatible API, Web, and CLI readers together after migrations 027 and 028. Floating legacy conversions require an approved cutover baseline; missing data stops the migration. See docs/visa-rate-cutover.md before deployment.

### Patch Changes

- Updated dependencies [d0aaab5]
  - @narumitw/otter-core@0.4.0
  - @narumitw/otter-contracts@0.4.0

## 0.3.1

### Patch Changes

- a521338: Accept ENCRYPTION_KEY as exactly 64 hexadecimal characters and reject invalid nonempty keys before deployment. Existing Base64 keys must be converted to hex without changing their decoded bytes.

## 0.3.0

### Minor Changes

- c0f8fe9: Add an authenticated Streamable HTTP MCP endpoint with expense tools and preserve existing API permissions. Forward local MCP requests through the Vite proxy.
- 1a6baf9: Add pi-ai provider connections and account-level model and thinking settings. Select the authentication method before searching providers. Store provider credentials with server-side encryption and keep AI inference out of scope.
  
  Keep new OpenAI connections on API-key authentication and use device authorization only for OpenAI Codex account sign-in. Reject fixed-port OpenAI OAuth before starting the SDK. Keep existing credentials and model preferences unchanged.

### Patch Changes

- Updated dependencies [1a6baf9]
  - @narumitw/otter-contracts@0.3.0

## 0.2.2

### Patch Changes

- 61b8ca6: Restore release tag publishing and release all workspace packages with a patch version.
- Updated dependencies [61b8ca6]
  - @narumitw/otter-core@0.3.1
  - @narumitw/otter-contracts@0.2.2
  - @narumitw/otter-exchange-rates@0.1.1
  - @narumitw/otter-visa-exchange-rates@0.2.1

## 0.2.1

### Patch Changes

- Updated dependencies [f87b31c]
  - @narumitw/otter-core@0.3.0
  - @narumitw/otter-contracts@0.2.1

## 0.2.0

### Minor Changes

- e7f44c8: Support SGD, GBP, AUD, CAD, and KRW for group creation, expenses, and Visa settlements. Preserve currency precision and distinguish missing bank spot quotes from fixed estimates. Keep base-currency previews consistent with saved balances when quotes are missing, and update the agent-facing CLI reference. Apply migration 024 before deployment.
- a97eea8: Add optional Visa-based settlements in a user-selected currency. Save dated source-to-target rates for all expenses, round in the selected currency, preserve original amounts and base-currency snapshots, and support history and backups. Keep the option off by default.

### Patch Changes

- Updated dependencies [e7f44c8]
- Updated dependencies [109b3ce]
- Updated dependencies [a97eea8]
  - @narumitw/otter-core@0.2.0
  - @narumitw/otter-contracts@0.2.0
  - @narumitw/otter-visa-exchange-rates@0.2.0

## 0.1.2

### Patch Changes

- dd29121: Allow selecting or taking a receipt photo while creating an expense, and return the created expense ID for safe attachment and retry.
- Updated dependencies [dd29121]
  - @narumitw/otter-contracts@0.1.2

## 0.1.1

### Patch Changes

- 4cd3500: Allow group owners to duplicate participants and currency preferences into a new empty group.
- 5144017: Queue new expenses on an already-loaded offline workspace and safely replay them once online using durable, user-scoped operation receipts.
- Updated dependencies [75d04e7]
- Updated dependencies [3146193]
- Updated dependencies [5144017]
  - @narumitw/otter-core@0.1.1
  - @narumitw/otter-contracts@0.1.1
