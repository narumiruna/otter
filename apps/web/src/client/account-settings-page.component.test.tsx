// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { AccountSettingsPage } from "./account-settings-page.js";
import { languageOptions } from "./i18n/locales.js";
import { translations } from "./i18n/messages.js";
import { I18nProvider } from "./i18n.js";

vi.mock("./api-token-settings.js", () => ({
  ApiTokenSettings: ({
    onMutationChange,
    offline,
  }: {
    onMutationChange?: (active: boolean) => void;
    offline: boolean;
  }) => (
    <div>
      <button
        disabled={offline}
        onClick={() => onMutationChange?.(true)}
        type="button"
      >
        Start token mutation
      </button>
      <button onClick={() => onMutationChange?.(false)} type="button">
        Finish token mutation
      </button>
    </div>
  ),
}));

vi.mock("./ai-settings.js", () => ({
  AiSettings: ({
    disabled,
    onMutationChange,
  }: {
    disabled: boolean;
    onMutationChange: (active: boolean) => void;
  }) => (
    <div>
      <button
        disabled={disabled}
        onClick={() => onMutationChange(true)}
        type="button"
      >
        Start AI mutation
      </button>
      <button onClick={() => onMutationChange(false)} type="button">
        Finish AI mutation
      </button>
    </div>
  ),
}));

const account = {
  id: "user-1",
  name: "Alice",
  username: "alice",
  role: "user",
} as const;

afterEach(() => {
  vi.unstubAllGlobals();
});

test("renders account settings as a page and submits a username change", async () => {
  const user = userEvent.setup();
  const onClose = vi.fn();
  const onUpdate = vi.fn(async () => undefined);
  render(
    <AccountSettingsPage
      offline={false}
      onClose={onClose}
      onUpdate={onUpdate}
      user={account}
    />,
  );

  expect(screen.getByRole("region", { name: "帳號設定" })).toBeVisible();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  await waitFor(() =>
    expect(
      screen.getByRole("heading", { level: 2, name: "帳號設定" }),
    ).toHaveFocus(),
  );
  const input = screen.getByRole("textbox", { name: "使用者名稱" });
  expect(input).toHaveValue("alice");

  await user.clear(input);
  await user.type(input, "invalid username");
  await user.click(screen.getByRole("button", { name: "儲存" }));
  expect(
    await screen.findByText(
      "使用者名稱需為 3–32 個英文字母、數字、底線或連字號",
    ),
  ).toBeVisible();
  expect(onUpdate).not.toHaveBeenCalled();

  await user.clear(input);
  await user.type(input, "New_Alice");
  await user.click(screen.getByRole("button", { name: "儲存" }));
  expect(onUpdate).toHaveBeenCalledWith("New_Alice");
  expect(onClose).toHaveBeenCalledOnce();
});

test("closes the settings page without saving", async () => {
  const user = userEvent.setup();
  const onClose = vi.fn();
  const onUpdate = vi.fn();
  render(
    <AccountSettingsPage
      offline={false}
      onClose={onClose}
      onUpdate={onUpdate}
      user={account}
    />,
  );

  await user.click(screen.getByRole("button", { name: "取消" }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(onUpdate).not.toHaveBeenCalled();
});

test("blocks closing and username submission during a token mutation", async () => {
  const user = userEvent.setup();
  const onClose = vi.fn();
  const onUpdate = vi.fn();
  render(
    <AccountSettingsPage
      offline={false}
      onClose={onClose}
      onUpdate={onUpdate}
      user={account}
    />,
  );

  await user.click(
    screen.getByRole("button", { name: "Start token mutation" }),
  );
  const cancel = screen.getByRole("button", { name: "取消" });
  const save = screen.getByRole("button", { name: "儲存" });
  expect(cancel).toBeDisabled();
  expect(save).toBeDisabled();

  const form = save.closest("form");
  if (!form) throw new Error("Account settings form not found");
  fireEvent.submit(form);
  expect(onUpdate).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();

  await user.click(
    screen.getByRole("button", { name: "Finish token mutation" }),
  );
  expect(cancel).toBeEnabled();
  expect(save).toBeEnabled();
});

test("AI mutations block navigation, username submission, and token mutations until completion", async () => {
  const user = userEvent.setup();
  const onClose = vi.fn();
  const onUpdate = vi.fn();
  const onMutationChange = vi.fn();
  render(
    <I18nProvider initialLocale="en">
      <AccountSettingsPage
        offline={false}
        onClose={onClose}
        onUpdate={onUpdate}
        onMutationChange={onMutationChange}
        user={account}
      />
    </I18nProvider>,
  );
  await user.click(screen.getByRole("button", { name: "Start AI mutation" }));
  expect(onMutationChange).toHaveBeenLastCalledWith(true);
  const cancel = screen.getByRole("button", { name: "Cancel" });
  const back = screen.getByRole("button", { name: "Back to groups" });
  const save = screen.getByRole("button", { name: "Save" });
  expect(cancel).toBeDisabled();
  expect(back).toBeDisabled();
  expect(save).toBeDisabled();
  expect(
    screen.getByRole("button", { name: "Start token mutation" }),
  ).toBeDisabled();
  const form = save.closest("form");
  if (!form) throw new Error("Account settings form not found");
  fireEvent.submit(form);
  await user.click(cancel);
  await user.click(back);
  expect(onUpdate).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Finish AI mutation" }));
  expect(cancel).toBeEnabled();
  expect(back).toBeEnabled();
  expect(save).toBeEnabled();
  expect(
    screen.getByRole("button", { name: "Start token mutation" }),
  ).toBeEnabled();
  expect(onMutationChange).toHaveBeenLastCalledWith(false);
  await user.click(
    screen.getByRole("button", { name: "Start token mutation" }),
  );
  expect(
    screen.getByRole("button", { name: "Start AI mutation" }),
  ).toBeDisabled();
  await user.click(
    screen.getByRole("button", { name: "Finish token mutation" }),
  );
  expect(
    screen.getByRole("button", { name: "Start AI mutation" }),
  ).toBeEnabled();
});

test.each(languageOptions)(
  "changes the language to $locale without changing the username submission",
  async ({ locale }) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ passkeys: [] })),
    );
    const user = userEvent.setup();
    const onUpdate = vi.fn(async () => undefined);
    render(
      <I18nProvider initialLocale="zh-TW">
        <AccountSettingsPage
          offline={false}
          onClose={vi.fn()}
          onUpdate={onUpdate}
          user={account}
        />
      </I18nProvider>,
    );

    await waitFor(() =>
      expect(
        screen.getByRole("heading", { level: 2, name: "帳號設定" }),
      ).toHaveFocus(),
    );
    await user.clear(screen.getByRole("textbox", { name: "使用者名稱" }));
    await user.type(
      screen.getByRole("textbox", { name: "使用者名稱" }),
      "New_Alice",
    );
    for (const option of languageOptions) {
      expect(
        screen.getByRole("option", { name: option.label }),
      ).toHaveAttribute("lang", option.locale);
    }
    await user.selectOptions(
      screen.getByRole("combobox", { name: "語言" }),
      locale,
    );

    expect(
      screen.getByRole("heading", {
        level: 2,
        name: translations[locale].accountSettings,
      }),
    ).toBeVisible();
    expect(document.documentElement.lang).toBe(locale);
    expect(
      screen.getByRole("combobox", { name: translations[locale].language }),
    ).toHaveValue(locale);
    expect(
      screen.getByRole("textbox", { name: translations[locale].username }),
    ).toHaveValue("New_Alice");
    await user.click(
      screen.getByRole("button", { name: translations[locale].save }),
    );
    expect(onUpdate).toHaveBeenCalledExactlyOnceWith("New_Alice");
  },
);
