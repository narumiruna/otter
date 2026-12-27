// @vitest-environment jsdom

import type { AdminUsersResponse, User } from "@narumitw/otter-contracts";
import { Theme } from "@radix-ui/themes";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { AdminUsersPage } from "./admin-users-page.js";
import { I18nProvider } from "./i18n.js";

const admin: User = {
  id: "a",
  name: "Alice",
  username: "alice",
  role: "admin",
};
const createdAt = "2026-05-12T01:23:45.000Z";
const alice = { ...admin, createdAt };
const members = Array.from({ length: 8 }, (_, i) => ({
  id: `id-${i}`,
  name: `Bob ${i}`,
  username: `bob_${i}`,
  role: "user" as const,
  createdAt,
}));
const counts = { admin: 1, user: 8 };
function response(users: AdminUsersResponse["users"], totals = counts) {
  return Response.json({ users, counts: totals });
}

function openDirectory(fetch: typeof window.fetch) {
  vi.stubGlobal("fetch", fetch);
  render(
    <Theme>
      <I18nProvider initialLocale="en">
        <QueryClientProvider client={new QueryClient()}>
          <AdminUsersPage user={admin} />
        </QueryClientProvider>
      </I18nProvider>
    </Theme>,
  );
  return userEvent.setup();
}

afterEach(() => vi.unstubAllGlobals());

test("shows public identity and pages through users, resetting the page for each filter", async () => {
  const first = [alice, ...members.slice(0, 7)];
  const fetch = vi
    .fn<typeof window.fetch>()
    .mockResolvedValueOnce(response(first))
    .mockResolvedValueOnce(response(members.slice(7)))
    .mockResolvedValueOnce(response(members))
    .mockResolvedValueOnce(response([...members].reverse()))
    .mockResolvedValueOnce(response([], { admin: 0, user: 0 }))
    .mockResolvedValueOnce(response([...members].reverse()));
  const user = openDirectory(fetch);
  const table = within(await screen.findByRole("table", { name: "All users" }));
  expect(
    table.getAllByRole("columnheader").map((node) => node.textContent),
  ).toEqual(["Display name", "Username", "Role", "Registration date"]);
  const me = within(table.getByRole("row", { name: /Alice/ }));
  expect(me.getByText("(You)")).toBeVisible();
  expect(me.getByText("@alice")).toBeVisible();
  expect(me.getByText("Administrator")).toBeVisible();
  expect(me.getByRole("time")).toHaveAttribute("datetime", createdAt);
  expect(screen.getByText("1–8 of 9")).toBeVisible();
  expect(screen.getByRole("button", { name: "Previous page" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Next page" }));
  expect(await screen.findByText("9–9 of 9")).toBeVisible();
  expect(screen.getByRole("button", { name: "Next page" })).toBeDisabled();
  expect(screen.queryByText("@alice")).toBeNull();
  await user.click(screen.getByRole("button", { name: "User 8" }));
  expect(await screen.findByText("1–8 of 8")).toBeVisible();
  expect(screen.queryByRole("navigation")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Oldest first" }));
  await screen.findByText("@bob_7");
  expect(screen.getAllByRole("rowheader")[0]).toHaveTextContent("Bob 7");
  const search = screen.getByRole("searchbox");
  await user.type(search, " @Li & 王 ");
  expect(await screen.findByText("No matching users")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Clear filters" }));
  await screen.findByText("@bob_7");
  expect(search).toHaveValue("");
  expect(search).toHaveFocus();
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
    "/api/admin/users?order=asc&page=1",
    "/api/admin/users?order=asc&page=2",
    "/api/admin/users?order=asc&role=user&page=1",
    "/api/admin/users?order=desc&role=user&page=1",
    "/api/admin/users?order=desc&search=%40Li+%26+%E7%8E%8B&role=user&page=1",
    "/api/admin/users?order=desc&page=1",
  ]);
});

test("returns to the last available page when a username no longer matches", async () => {
  const remaining = { admin: 0, user: 8 };
  const fetch = vi
    .fn<typeof window.fetch>()
    .mockResolvedValueOnce(response([alice, ...members.slice(0, 7)]))
    .mockResolvedValueOnce(response(members, { admin: 0, user: 9 }))
    .mockResolvedValueOnce(response([], remaining))
    .mockResolvedValueOnce(response(members, remaining));
  const user = openDirectory(fetch);
  await screen.findByText("@alice");
  const heading = screen.getByRole("heading", { name: "All users" });
  await waitFor(() => expect(heading).toHaveFocus());
  await user.type(screen.getByRole("searchbox"), "bob");
  await screen.findByRole("button", { name: "User 9" });
  await user.click(screen.getByRole("button", { name: "Next page" }));
  expect(await screen.findByText("1–8 of 8")).toBeVisible();
  expect(screen.queryByText("No matching users")).toBeNull();
  expect(fetch).toHaveBeenLastCalledWith(
    "/api/admin/users?order=asc&search=bob&page=1",
    expect.anything(),
  );
});

test("shows a loading state and can retry a failed request", async () => {
  const fetch = vi
    .fn<typeof window.fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(response([alice], { admin: 1, user: 0 }));
  const user = openDirectory(fetch);
  expect(screen.getByRole("status")).toHaveTextContent("Loading");
  expect(await screen.findByRole("alert")).toHaveTextContent("Loading failed");
  await user.click(screen.getByRole("button", { name: "Reload" }));
  expect(await screen.findByText("@alice")).toBeVisible();
});

test.each([401, 403])(
  "removes all results when the API returns %i",
  async (status) => {
    const fetch = vi
      .fn<typeof window.fetch>()
      .mockResolvedValueOnce(response([alice], { admin: 1, user: 0 }))
      .mockResolvedValueOnce(new Response(null, { status }));
    const user = openDirectory(fetch);
    await screen.findByText("@alice");
    await user.click(screen.getByRole("button", { name: "Oldest first" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Only administrators",
    );
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByText("1 person")).toBeNull();
  },
);
