import { expect, test } from "@playwright/test";
import { accessible, mockWorkspace } from "./interface-fixtures.js";
import { expectNoOverflow } from "./layout-assertions.js";

test("closing registration requires confirmation; reopening restores signup", async ({
  page,
}) => {
  await mockWorkspace(page);
  let enabled = true;
  const writes: unknown[] = [];
  await page.route("**/api/config", (route) =>
    route.fulfill({
      json: { devLoginCredentials: null, publicRegistrationEnabled: enabled },
    }),
  );
  await page.route("**/api/admin/settings", (route) => {
    const request = route.request();
    expect(request.method()).toBe("PATCH");
    const body = request.postDataJSON();
    writes.push(body);
    enabled = body.publicRegistrationEnabled;
    return route.fulfill({ json: body });
  });
  await page.goto("/?account=admin");
  const toggle = page.getByRole("switch", {
    name: "Allow public registration",
  });
  await expect(toggle).toBeChecked();
  await expectNoOverflow(page);
  await accessible(page);
  await toggle.press("Space");
  const dialog = page.getByRole("dialog", {
    name: "Close public registration?",
  });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(toggle).toBeFocused();
  await expect(toggle).toBeChecked();
  expect(writes).toEqual([]);

  await toggle.click();
  await expect(dialog).toBeVisible();
  await page.context().setOffline(true);
  await expect(dialog).toHaveCount(0);
  await expect(toggle).toBeDisabled();
  await page.context().setOffline(false);
  await expect(toggle).toBeEnabled();
  expect(writes).toEqual([]);
  await toggle.click();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close registration" }).click();
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeFocused();
  await expect(page.getByText("Site settings saved.")).toBeVisible();
  await page.reload();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(toggle).toBeChecked();
  expect(writes).toEqual([
    { publicRegistrationEnabled: false },
    { publicRegistrationEnabled: true },
  ]);
});

test("a lost response refreshes the setting; a rejected session removes the switch", async ({
  page,
}) => {
  await mockWorkspace(page);
  let enabled = false;
  await page.route("**/api/config", (route) =>
    route.fulfill({
      json: { devLoginCredentials: null, publicRegistrationEnabled: enabled },
    }),
  );
  await page.route("**/api/admin/settings", (route) => {
    if (enabled) return route.fulfill({ status: 403 });
    enabled = true;
    return route.fulfill({ status: 503 });
  });
  await page.goto("/?account=admin");
  const toggle = page.getByRole("switch", {
    name: "Allow public registration",
  });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(page.getByRole("alert")).toContainText(
    "Could not confirm the change",
  );
  await expect(toggle).toBeChecked();
  await toggle.click();
  await page.getByRole("button", { name: "Close registration" }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "Only administrators can view this page.",
  );
  await expect(toggle).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Site settings" }),
  ).toBeFocused();
});

test("settings can be reloaded after a failed read and cannot be changed again during a save", async ({
  page,
}) => {
  await mockWorkspace(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Alex's account menu" }).click();
  let reads = 0;
  await page.route("**/api/config", (route) =>
    ++reads === 1
      ? route.fulfill({ status: 503 })
      : route.fulfill({ json: { publicRegistrationEnabled: false } }),
  );
  await page.getByRole("menuitem", { name: "Site administration" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Could not load site settings",
  );
  await page.getByRole("button", { name: "Reload" }).click();
  const toggle = page.getByRole("switch", {
    name: "Allow public registration",
  });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  const pending = Promise.withResolvers<void>();
  await page.route("**/api/admin/settings", async (route) => {
    await pending.promise;
    await route.fulfill({ json: { publicRegistrationEnabled: true } });
  });
  const back = page.getByRole("button", { name: "Back to groups" });
  try {
    await toggle.click();
    await expect(toggle).toBeDisabled();
    await expect(back).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "All users" }),
    ).toBeDisabled();
    await expect(toggle).not.toBeChecked();
  } finally {
    pending.resolve();
  }
  await expect(toggle).toBeChecked();
  await expect(back).toBeEnabled();
  await back.click();
  await expect(toggle).toHaveCount(0);
});
