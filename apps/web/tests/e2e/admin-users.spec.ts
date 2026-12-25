import type { AdminUsersResponse } from "@narumitw/otter-contracts";
import { expect, test } from "@playwright/test";
import {
  accessible,
  exampleTrip,
  mockWorkspace,
} from "./interface-fixtures.js";
import { expectNoOverflow } from "./layout-assertions.js";

const directory: AdminUsersResponse = {
  users: [
    {
      id: "owner",
      name: "Alex",
      username: "alex",
      role: "admin",
      createdAt: "2026-05-01T12:00:00Z",
    },
    {
      id: "bob",
      name: "Bob".repeat(26),
      username: "b".repeat(32),
      role: "user",
      createdAt: "2026-05-12T12:00:00Z",
    },
  ],
  counts: { admin: 1, user: 1 },
};

test("the admin directory preserves an expense draft across Back, Forward and account pages", async ({
  page,
}) => {
  const trip = exampleTrip();
  await mockWorkspace(page, trip);
  await page.route("**/api/admin/users?*", (route) =>
    route.fulfill({ json: directory }),
  );
  await page.goto(
    `/?trip=${trip.id}&view=expenses&mode=edit-expense&expense=dinner`,
  );
  const draft = page.getByLabel("Description", { exact: true });
  await draft.fill("Unsaved dinner");
  const source = page.url();
  const trigger = page.getByRole("button", { name: "Alex's account menu" });
  await trigger.focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  const siteMenu = page.getByRole("menuitem", { name: "Site administration" });
  await expect(siteMenu).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`${source}&account=admin`);
  await expect(
    page.getByRole("heading", { name: "Site settings" }),
  ).toBeFocused();
  await expect(
    page.getByRole("switch", { name: "Allow public registration" }),
  ).toBeChecked();
  const users = page.getByRole("button", { name: "All users" });
  await users.click();
  await expect(page).toHaveURL(`${source}&account=users`);
  await expect(page.getByRole("heading", { name: "All users" })).toBeFocused();
  await expect(draft).not.toBeVisible();
  const table = page.getByRole("table", { name: "All users" });
  await expect(table.getByText("@alex")).toBeVisible();
  await expectNoOverflow(page);
  await accessible(page);
  await page.goBack();
  await expect(trigger).toBeFocused();
  await expect(draft).toHaveValue("Unsaved dinner");
  await page.goForward();
  await expect(table).toBeVisible();
  await trigger.click();
  await expect(siteMenu).toHaveAttribute("aria-current", "page");
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowDown");
  await expect(siteMenu).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(trigger).toBeFocused();
  await expect(table).toBeVisible();
  await trigger.click();
  await page.getByRole("menuitem", { name: "Account settings" }).click();
  await expect(page).toHaveURL(`${source}&account=settings`);
  await trigger.click();
  await siteMenu.click();
  await users.click();
  await expect(table).toBeVisible();
  await page.getByRole("button", { name: "Back to groups" }).click();
  await expect(page).toHaveURL(source);
  await expect(draft).toHaveValue("Unsaved dinner");
});

test("the mobile directory keeps long names, roles and dates visible without horizontal scrolling", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  const trip = exampleTrip();
  await mockWorkspace(page, trip, "editor", "zh-TW");
  await page.route("**/api/admin/users?*", (route) =>
    route.fulfill({ json: directory }),
  );
  await page.goto("/?account=users");
  const table = page.getByRole("table", { name: "所有使用者" });
  await expect(table.getByRole("rowheader")).toHaveCount(2);
  await expect(table.getByText("管理員")).toBeInViewport();
  await expect(table.getByRole("time").last()).toBeVisible();
  await expect(
    table.getByText(`@${directory.users[1].username}`),
  ).toBeVisible();
  await expectNoOverflow(page);
  expect(
    await table.evaluate(
      (el) => el.scrollWidth <= el.clientWidth && el.clientHeight > 0,
    ),
  ).toBe(true);
  await accessible(page);
  const sections = page.getByRole("combobox", { name: "網站管理" });
  await sections.selectOption({ label: "網站設定" });
  await expect(
    page.getByRole("switch", { name: "允許公開註冊" }),
  ).toBeChecked();
  await expectNoOverflow(page);
  await accessible(page);
  await sections.selectOption({ label: "所有使用者" });
  await expect(table).toBeVisible();
  await page.getByRole("button", { name: "返回群組" }).click();
  await expect(page).toHaveURL(`/?trip=${trip.id}`);
  await expect(table).toHaveCount(0);
});

test("an ordinary account cannot open the directory even as a group owner", async ({
  page,
}) => {
  await mockWorkspace(page);
  await page.route("**/api/me", (route) =>
    route.fulfill({
      json: {
        user: { id: "owner", username: "alex", name: "Alex", role: "user" },
      },
    }),
  );
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/admin/")) requests.push(request.url());
  });
  await page.goto("/?account=users");
  await expect(page.getByRole("alert")).toHaveText(
    "Only administrators can view this page.",
  );
  await expect(page.getByRole("table")).toHaveCount(0);
  await page.getByRole("button", { name: "Alex's account menu" }).click();
  await expect(
    page.getByRole("menuitem", { name: "Account settings" }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: "Site administration" }),
  ).toHaveCount(0);
  await page.goto("/?account=admin");
  await expect(page.getByRole("alert")).toHaveText(
    "Only administrators can view this page.",
  );
  await expect(page.getByRole("switch")).toHaveCount(0);
  expect(requests).toEqual([]);
});
