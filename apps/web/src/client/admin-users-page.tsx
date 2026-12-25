import {
  type AdminUsersResponse,
  adminUsersPageSize,
  type User,
  type UserRole,
} from "@narumitw/otter-contracts";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  CheckCircledIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  Cross2Icon,
  EyeOpenIcon,
  MagnifyingGlassIcon,
} from "@radix-ui/react-icons";
import { Table, TextField } from "@radix-ui/themes";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ApiResponseError, api } from "./client-support.js";
import { useI18n } from "./i18n.js";

type RoleFilter = UserRole | "all";

export function AdminUsersPage({
  user,
  onClose,
}: {
  user: User;
  onClose: () => void;
}) {
  const { locale, messages } = useI18n();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => heading.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  const searchInput = useRef<HTMLInputElement>(null);
  const [input, setInput] = useState("");
  const [search, setSearch] = useState("");
  const [role, setRole] = useState<RoleFilter>("all");
  const [ascending, setAscending] = useState(true);
  const [page, setPage] = useState(1);

  useEffect(() => {
    if (input.trim() === search) return;
    const timer = window.setTimeout(() => {
      setSearch(input.trim());
      setPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [input, search]);

  const params = new URLSearchParams({ order: ascending ? "asc" : "desc" });
  if (search) params.set("search", search);
  if (role !== "all") params.set("role", role);
  const filters = params.toString();
  const query = useQuery({
    enabled: user.role === "admin",
    queryKey: ["admin-users", user.id, filters, page],
    queryFn: ({ signal }) =>
      api<AdminUsersResponse>(`/api/admin/users?${filters}&page=${page}`, {
        signal,
      }),
    gcTime: 0,
    retry: false,
    placeholderData: (data, previous) =>
      previous?.queryKey[1] === user.id && previous.queryKey[2] === filters
        ? data
        : undefined,
  });

  function clearSearch() {
    setInput("");
    setSearch("");
    setPage(1);
    searchInput.current?.focus();
  }

  const denied =
    user.role !== "admin" ||
    (query.error instanceof ApiResponseError &&
      (query.error.status === 401 || query.error.status === 403));

  const counts = query.data?.counts;
  const totals = counts && { ...counts, all: counts.admin + counts.user };
  const total = totals?.[role] ?? 0;
  const pages = Math.ceil(total / adminUsersPageSize);
  // A username can stop matching between page requests.
  useEffect(() => {
    if (
      query.isSuccess &&
      !query.isPlaceholderData &&
      pages > 0 &&
      page > pages
    )
      setPage(pages);
  }, [page, pages, query.isSuccess, query.isPlaceholderData]);

  const labels = {
    all: messages.allRoles,
    admin: messages.adminRole,
    user: messages.userRole,
  };
  const number = new Intl.NumberFormat(locale);
  const SortIcon = ascending ? ArrowUpIcon : ArrowDownIcon;
  return (
    <section className="admin-users" aria-labelledby="admin-users-title">
      <header className="account-settings-header">
        <Button variant="ghost" onClick={onClose}>
          <ArrowLeftIcon aria-hidden="true" />
          {messages.backToGroups}
        </Button>
        <div className="admin-users-title">
          <div className="admin-users-heading">
            <h2 id="admin-users-title" ref={heading} tabIndex={-1}>
              {messages.allUsers}
            </h2>
            {!denied &&
              !query.isError &&
              !search &&
              totals &&
              messages.countPeople({ count: totals.all })}
          </div>
          <span>
            <EyeOpenIcon aria-hidden="true" />
            {messages.readOnlyLabel}
          </span>
        </div>
      </header>
      {denied ? (
        <p role="alert">{messages.adminOnly}</p>
      ) : (
        <>
          <div className="admin-users-tools">
            <TextField.Root
              ref={searchInput}
              type="search"
              autoComplete="off"
              maxLength={256}
              className="otter-input"
              aria-label={messages.userSearch}
              placeholder={messages.userSearch}
              value={input}
              onChange={(event) => setInput(event.target.value)}
            >
              <TextField.Slot>
                <MagnifyingGlassIcon aria-hidden="true" />
              </TextField.Slot>
              {input ? (
                <TextField.Slot>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={messages.clear}
                    onClick={clearSearch}
                  >
                    <Cross2Icon aria-hidden="true" />
                  </Button>
                </TextField.Slot>
              ) : null}
            </TextField.Root>
            <fieldset
              className="admin-users-roles"
              aria-label={messages.userRoleLabel}
            >
              {(["all", "admin", "user"] as const).map((value) => (
                <Button
                  key={value}
                  variant="ghost"
                  aria-pressed={role === value}
                  onClick={() => {
                    setRole(value);
                    setPage(1);
                  }}
                >
                  {labels[value]}{" "}
                  {totals && <small>{number.format(totals[value])}</small>}
                </Button>
              ))}
            </fieldset>
            <Button
              className="admin-users-order"
              variant="outline"
              onClick={() => {
                setAscending(!ascending);
                setPage(1);
              }}
            >
              <SortIcon aria-hidden="true" />
              {ascending ? messages.oldestFirst : messages.newestFirst}
            </Button>
          </div>
          <div
            className="surface admin-users-results"
            aria-busy={query.isFetching}
          >
            {query.isError ? (
              <div className="admin-users-notice" role="alert">
                {messages.loadingFailed}
                <Button variant="outline" onClick={() => void query.refetch()}>
                  {messages.reload}
                </Button>
              </div>
            ) : query.isPending || (total > 0 && !query.data.users.length) ? (
              <p className="admin-users-notice" role="status">
                {messages.loading}
              </p>
            ) : !query.data.users.length ? (
              <div className="admin-users-notice" role="status">
                {messages.noMatchingUsers}
                <Button
                  variant="outline"
                  onClick={() => {
                    setRole("all");
                    clearSearch();
                  }}
                >
                  {messages.clearFilters}
                </Button>
              </div>
            ) : (
              <>
                <UsersTable users={query.data.users} currentUserId={user.id} />
                <PageFooter
                  page={page}
                  onChange={setPage}
                  length={query.data.users.length}
                  total={total}
                  pages={pages}
                  loading={query.isPlaceholderData}
                />
              </>
            )}
          </div>
        </>
      )}
    </section>
  );
}

function PageFooter({
  page,
  pages,
  onChange,
  length,
  total,
  loading,
}: {
  page: number;
  pages: number;
  onChange: (page: number) => void;
  length: number;
  total: number;
  loading: boolean;
}) {
  const { locale, messages } = useI18n();
  const number = new Intl.NumberFormat(locale);
  const firstPage = Math.max(1, Math.min(page - 1, pages - 2));
  const offset = (page - 1) * adminUsersPageSize;
  return (
    <footer className="admin-users-footer">
      <span role="status">
        {loading
          ? messages.loading
          : messages.userRange({
              start: number.format(offset + 1),
              end: number.format(offset + length),
              total: number.format(total),
            })}
      </span>
      {pages > 1 && (
        <nav aria-label={messages.allUsers}>
          <Button
            variant="ghost"
            size="icon"
            aria-label={messages.previousPage}
            disabled={page <= 1}
            onClick={() => onChange(page - 1)}
          >
            <ChevronLeftIcon aria-hidden="true" />
          </Button>
          {Array.from(
            { length: Math.min(pages, 3) },
            (_, index) => firstPage + index,
          ).map((n) => (
            <Button
              key={n}
              variant={n === page ? "secondary" : "ghost"}
              aria-current={n === page ? "page" : undefined}
              onClick={() => onChange(n)}
            >
              {number.format(n)}
            </Button>
          ))}
          <Button
            variant="ghost"
            size="icon"
            aria-label={messages.nextPage}
            disabled={page >= pages}
            onClick={() => onChange(page + 1)}
          >
            <ChevronRightIcon aria-hidden="true" />
          </Button>
        </nav>
      )}
    </footer>
  );
}

function UsersTable({
  users,
  currentUserId,
}: {
  users: AdminUsersResponse["users"];
  currentUserId: string;
}) {
  const { locale, messages } = useI18n();
  const date = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return (
    <Table.Root className="admin-users-table">
      <caption className="sr-only">{messages.allUsers}</caption>
      <Table.Header>
        <Table.Row>
          <Table.ColumnHeaderCell>
            {messages.displayName}
          </Table.ColumnHeaderCell>
          <Table.ColumnHeaderCell>{messages.username}</Table.ColumnHeaderCell>
          <Table.ColumnHeaderCell>
            {messages.userRoleLabel}
          </Table.ColumnHeaderCell>
          <Table.ColumnHeaderCell>
            {messages.registeredOn}
          </Table.ColumnHeaderCell>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {users.map((user) => (
          <Table.Row key={user.id}>
            <Table.RowHeaderCell>
              <div className="admin-users-name">
                <span className="user-avatar" aria-hidden="true">
                  {Array.from(user.name)[0]?.toLocaleUpperCase(locale)}
                </span>
                <span dir="auto">
                  {user.name}{" "}
                  {user.id === currentUserId && <small>({messages.you})</small>}
                </span>
              </div>
            </Table.RowHeaderCell>
            <Table.Cell>@{user.username}</Table.Cell>
            <Table.Cell>
              {user.role === "admin" ? (
                <span className="admin-users-admin">
                  <CheckCircledIcon aria-hidden="true" />
                  {messages.adminRole}
                </span>
              ) : (
                messages.userRole
              )}
            </Table.Cell>
            <Table.Cell>
              <time dateTime={user.createdAt}>
                {date.format(new Date(user.createdAt))}
              </time>
            </Table.Cell>
          </Table.Row>
        ))}
      </Table.Body>
    </Table.Root>
  );
}
