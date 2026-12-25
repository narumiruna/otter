# @narumitw/otter-contracts

## 0.5.0

### Minor Changes

- [#174](https://github.com/narumiruna/otter/pull/174) [`c53c334`](https://github.com/narumiruna/otter/commit/c53c33490608d785c843086116e12862f20a594b) Thanks [@narumiruna](https://github.com/narumiruna)! - Add a site administration area where administrators can close or reopen public registration and view all registered users.

- [#171](https://github.com/narumiruna/otter/pull/171) [`c73cabb`](https://github.com/narumiruna/otter/commit/c73cabb6a9ed48421397139371d06043a1f14014) Thanks [@narumiruna](https://github.com/narumiruna)! - Assign the admin role to the first account and the user role to later accounts. Show each user their role in the account menu.

- [#173](https://github.com/narumiruna/otter/pull/173) [`334a5cd`](https://github.com/narumiruna/otter/commit/334a5cdff5eb101301f73994e5a7f4ef1d3f5c7b) Thanks [@narumiruna](https://github.com/narumiruna)! - Let administrators search, filter, and page through registered users in a read-only directory.

## 0.4.2

### Patch Changes

- 5e50bed: Enable expense-date Visa settlements for new groups and remove the browser manual-rate panel.
  
  When settlement and base currencies match, reuse saved conversions without a separate Visa request. Preserve historical snapshots, backup compatibility, and selected-currency payment rules.
- Updated dependencies [5e50bed]
  - @narumitw/otter-core@0.4.2

## 0.4.1

### Patch Changes

- Updated dependencies [81406ec]
  - @narumitw/otter-core@0.4.1

## 0.4.0

### Minor Changes

- d0aaab5: Use Visa as the only automatic exchange-rate source. Save dated base-currency, payment, and bridge snapshots without bank or fixed-rate fallback. Keep historical snapshots and the bank-rate workspace. Export complete version 3 backups and retain old backup readers.
  
  Deploy compatible API, Web, and CLI readers together after migrations 027 and 028. Floating legacy conversions require an approved cutover baseline; missing data stops the migration. See docs/visa-rate-cutover.md before deployment.

### Patch Changes

- Updated dependencies [d0aaab5]
  - @narumitw/otter-core@0.4.0

## 0.3.0

### Minor Changes

- 1a6baf9: Add pi-ai provider connections and account-level model and thinking settings. Select the authentication method before searching providers. Store provider credentials with server-side encryption and keep AI inference out of scope.
  
  Keep new OpenAI connections on API-key authentication and use device authorization only for OpenAI Codex account sign-in. Reject fixed-port OpenAI OAuth before starting the SDK. Keep existing credentials and model preferences unchanged.

## 0.2.2

### Patch Changes

- 61b8ca6: Restore release tag publishing and release all workspace packages with a patch version.
- Updated dependencies [61b8ca6]
  - @narumitw/otter-core@0.3.1

## 0.2.1

### Patch Changes

- Updated dependencies [f87b31c]
  - @narumitw/otter-core@0.3.0

## 0.2.0

### Minor Changes

- e7f44c8: Support SGD, GBP, AUD, CAD, and KRW for group creation, expenses, and Visa settlements. Preserve currency precision and distinguish missing bank spot quotes from fixed estimates. Keep base-currency previews consistent with saved balances when quotes are missing, and update the agent-facing CLI reference. Apply migration 024 before deployment.
- a97eea8: Add optional Visa-based settlements in a user-selected currency. Save dated source-to-target rates for all expenses, round in the selected currency, preserve original amounts and base-currency snapshots, and support history and backups. Keep the option off by default.

### Patch Changes

- Updated dependencies [e7f44c8]
- Updated dependencies [a97eea8]
  - @narumitw/otter-core@0.2.0

## 0.1.2

### Patch Changes

- dd29121: Allow selecting or taking a receipt photo while creating an expense, and return the created expense ID for safe attachment and retry.

## 0.1.1

### Patch Changes

- 75d04e7: Allow participants to settle another member's net balance through a designated representative without changing expense splits. Release the bundled CLI settlement preview with the new behavior.
- 3146193: Expose the per-group API write setting in trip payloads. API token writes are disabled by default until the group owner enables them in the browser.
- 5144017: Queue new expenses on an already-loaded offline workspace and safely replay them once online using durable, user-scoped operation receipts.
- Updated dependencies [75d04e7]
- Updated dependencies [3146193]
  - @narumitw/otter-core@0.1.1
