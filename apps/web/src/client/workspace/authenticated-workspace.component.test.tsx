// @vitest-environment jsdom
import "fake-indexeddb/auto";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import type { AppBootstrap } from "../app-bootstrap.js";
import type { TripPayload, TripSummary } from "../client-support.js";
import { changeExpense, queueExpense } from "../expense-queue.js";
import { useI18n } from "../i18n.js";
import { TestI18nProvider as I18nProvider } from "../test-providers.js";
import { AuthenticatedWorkspace } from "./authenticated-workspace.js";

function SwitchToEnglish() {
  const { setLocale } = useI18n();
  return (
    <button type="button" onClick={() => setLocale("en")}>
      Switch to English
    </button>
  );
}

const trips: TripSummary[] = [
  {
    baseCurrency: "TWD",
    expenseCount: 0,
    id: "trip_1",
    name: "目前群組",
    participantCount: 1,
  },
  {
    baseCurrency: "TWD",
    expenseCount: 0,
    id: "trip_2",
    name: "第二個群組",
    participantCount: 1,
  },
];

const selected: TripPayload = {
  balances: [],
  collaborators: [],
  currentUserRole: "owner",
  settlements: [],
  shareLinks: [],
  trip: {
    baseCurrency: "TWD",
    createdAt: "2026-09-19T00:00:00.000Z",
    expenses: [],
    id: "trip_1",
    name: "目前群組",
    ownerId: "user_1",
    participants: [{ id: "participant_1", name: "Alice" }],
  },
};

const bootstrap: AppBootstrap = {
  archivedTrips: [],
  readonlyShare: false,
  selected,
  trips,
  user: { id: "user_1", name: "Alice", username: "alice", role: "user" },
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test.each(["SGD", "GBP", "AUD", "CAD", "KRW"] as const)(
  "creates a group directly in %s",
  async (baseCurrency) => {
    window.history.replaceState({}, "", "/");
    vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
    const created: TripPayload = {
      ...selected,
      trip: {
        ...selected.trip,
        baseCurrency,
        id: "new_trip",
        name: "New trip",
      },
    };
    let didCreate = false;
    const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/trips" && init?.method === "POST") {
        didCreate = true;
        expect(JSON.parse(String(init.body))).toEqual({
          baseCurrency,
          name: "New trip",
        });
        return Response.json(created, { status: 201 });
      }
      if (path === "/api/trips")
        return Response.json({
          archivedTrips: [],
          trips: didCreate
            ? [
                {
                  baseCurrency,
                  id: "new_trip",
                  name: "New trip",
                  expenseCount: 0,
                  participantCount: 1,
                },
              ]
            : [],
        });
      if (path === "/api/trips/new_trip") return Response.json(created);
      throw new Error(`Unexpected request: ${path}`);
    });
    vi.stubGlobal("fetch", fetcher);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const view = render(
      <I18nProvider initialLocale="en">
        <QueryClientProvider client={client}>
          <AuthenticatedWorkspace
            announce={() => undefined}
            bootstrap={{ ...bootstrap, selected: null, trips: [] }}
            offline={false}
            webMcpEnabled={false}
          />
        </QueryClientProvider>
      </I18nProvider>,
    );
    try {
      const user = userEvent.setup();
      await user.click(
        view.getAllByRole("button", { name: "Create group" })[0],
      );
      const dialog = within(view.getByRole("dialog"));
      await user.type(dialog.getByLabelText("Group name"), "New trip");
      await user.selectOptions(
        dialog.getByLabelText("Base currency"),
        baseCurrency,
      );
      await user.click(dialog.getByRole("button", { name: "Create group" }));
      expect(
        await view.findByRole("heading", { name: "New trip" }),
      ).toBeVisible();
      expect(client.getQueryData(["trip", "new_trip"])).toEqual(created);
    } finally {
      view.unmount();
      client.clear();
    }
  },
);

test("copying a group adds it to the switcher and navigates without reloading the collection", async () => {
  window.history.replaceState({}, "", "/?trip=trip_1&view=more");
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  const copied: TripPayload = {
    ...selected,
    trip: {
      ...selected.trip,
      id: "trip_copy",
      name: "目前群組 (copy)",
      participants: [{ id: "participant_copy", name: "Alice" }],
    },
  };
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/trips") {
      return Response.json({ archivedTrips: [], trips });
    }
    if (path === "/api/trips/trip_1/copy" && init?.method === "POST") {
      // A listing refresh may already include the committed copy.
      client.setQueryData(["trips"], {
        archivedTrips: [],
        trips: [
          ...trips,
          {
            baseCurrency: copied.trip.baseCurrency,
            expenseCount: 0,
            id: copied.trip.id,
            name: copied.trip.name,
            participantCount: copied.trip.participants.length,
          },
        ],
      });
      return Response.json(copied, { status: 201 });
    }
    if (path === "/api/trips/trip_1") return Response.json(selected);
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal("fetch", fetcher);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const view = render(
    <I18nProvider initialLocale="zh-TW">
      <QueryClientProvider client={client}>
        <AuthenticatedWorkspace
          announce={() => undefined}
          bootstrap={bootstrap}
          offline={false}
          webMcpEnabled={false}
        />
      </QueryClientProvider>
    </I18nProvider>,
  );
  try {
    const user = userEvent.setup();
    await user.click(view.getByRole("button", { name: "複製群組" }));
    await user.click(
      within(view.getByRole("dialog")).getByRole("button", {
        name: "複製群組",
      }),
    );
    expect(
      await view.findByRole("heading", { name: "目前群組 (copy)" }),
    ).toBeVisible();
    expect(
      within(view.getByRole("complementary", { name: "群組切換" })).getByRole(
        "button",
        { name: /目前群組 \(copy\)/ },
      ),
    ).toBeVisible();
    expect(window.location.search).toContain("trip=trip_copy");
    expect(
      client
        .getQueryData<{ trips: TripSummary[] }>(["trips"])
        ?.trips.filter((trip) => trip.id === "trip_copy"),
    ).toHaveLength(1);
    expect(client.getQueryData(["trip", "trip_copy"])).toEqual(copied);
    expect(fetcher).toHaveBeenCalledWith(
      "/api/trips/trip_1/copy",
      expect.objectContaining({ method: "POST" }),
    );
  } finally {
    view.unmount();
    client.clear();
  }
});

test("copy stays selected when an older group listing finishes after the copy", async () => {
  window.history.replaceState({}, "", "/?trip=trip_1&view=more");
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  const copied: TripPayload = {
    ...selected,
    trip: { ...selected.trip, id: "trip_copy", name: "目前群組 (copy)" },
  };
  let deliverListing!: (response: Response) => void;
  const listing = new Promise<Response>((resolve) => {
    deliverListing = resolve;
  });
  const fetcher = vi.fn((path: string, init?: RequestInit) => {
    if (path === "/api/trips") return listing;
    if (path === "/api/trips/trip_1/copy" && init?.method === "POST")
      return Promise.resolve(Response.json(copied, { status: 201 }));
    if (path === "/api/trips/trip_1")
      return Promise.resolve(Response.json(selected));
    if (path === "/api/trips/trip_copy")
      return Promise.resolve(Response.json(copied));
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal("fetch", fetcher);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <I18nProvider initialLocale="zh-TW">
      <QueryClientProvider client={client}>
        <AuthenticatedWorkspace
          announce={() => undefined}
          bootstrap={bootstrap}
          offline={false}
          webMcpEnabled={false}
        />
      </QueryClientProvider>
    </I18nProvider>,
  );
  try {
    await waitFor(() =>
      expect(fetcher).toHaveBeenCalledWith(
        "/api/trips",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );
    const user = userEvent.setup();
    await user.click(view.getByRole("button", { name: "複製群組" }));
    await user.click(
      within(view.getByRole("dialog")).getByRole("button", {
        name: "複製群組",
      }),
    );
    expect(
      await view.findByRole("heading", { name: "目前群組 (copy)" }),
    ).toBeVisible();
    await act(async () => {
      deliverListing(Response.json({ archivedTrips: [], trips }));
      await listing;
    });
    expect(window.location.search).toContain("trip=trip_copy");
    expect(
      within(view.getByRole("complementary", { name: "群組切換" })).getByRole(
        "button",
        { name: /目前群組 \(copy\)/ },
      ),
    ).toBeVisible();
  } finally {
    view.unmount();
    client.clear();
  }
});

test("copying cannot discard an unsaved queued expense draft", async () => {
  const trip = {
    ...selected.trip,
    participants: [
      ...selected.trip.participants,
      { id: "participant_2", name: "Bob" },
    ],
  };
  const queued = await queueExpense("user_1", trip.id, {
    amount: "100",
    currency: "TWD",
    description: "Queued lunch",
    expenseDate: "2026-09-26",
    paidById: "participant_1",
    participantIds: ["participant_1", "participant_2"],
    category: "其他",
    tags: "",
    splitMode: "equal",
    splitValues: {},
  });
  window.history.replaceState({}, "", `/?trip=${trip.id}&view=more`);
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const view = render(
    <I18nProvider initialLocale="en">
      <QueryClientProvider client={client}>
        <AuthenticatedWorkspace
          announce={() => undefined}
          bootstrap={{ ...bootstrap, selected: { ...selected, trip } }}
          offline={false}
          webMcpEnabled={false}
        />
      </QueryClientProvider>
    </I18nProvider>,
  );
  try {
    const user = userEvent.setup();
    const duplicate = view.getByRole("button", { name: "Duplicate group" });
    expect(duplicate).toBeEnabled();
    await user.click(await view.findByRole("button", { name: "Edit draft" }));
    const description = await view.findByLabelText("Description");
    await user.type(description, " changed");
    expect(duplicate).toBeDisabled();
    await user.click(duplicate);
    expect(fetcher).not.toHaveBeenCalled();
    expect(description).toHaveValue("Queued lunch changed");
    expect(window.location.search).toContain(`trip=${trip.id}`);
  } finally {
    view.unmount();
    client.clear();
    await changeExpense(queued.id, "user_1", trip.id, () => null);
  }
});

test("recorded and queued expense editors cannot overlap or reset dirty navigation protection", async () => {
  const trip = {
    ...selected.trip,
    id: "trip_queue_recorded",
    participants: [
      ...selected.trip.participants,
      { id: "participant_2", name: "Bob" },
    ],
    expenses: [
      {
        id: "recorded",
        version: 1,
        amountMinor: 100,
        currency: "TWD" as const,
        description: "Dinner",
        expenseDate: "2026-09-26",
        createdAt: "2026-09-26T00:00:00Z",
        paidById: "participant_1",
        participantIds: ["participant_1", "participant_2"],
      },
    ],
  };
  await queueExpense("user_1", trip.id, {
    amount: "200",
    currency: "TWD",
    description: "Queued lunch",
    expenseDate: "2026-09-26",
    paidById: "participant_1",
    participantIds: ["participant_1", "participant_2"],
    category: "其他",
    tags: "",
    splitMode: "equal",
    splitValues: {},
  });
  window.history.replaceState({}, "", `/?trip=${trip.id}&view=expenses`);
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const user = userEvent.setup();
  const view = render(
    <I18nProvider initialLocale="en">
      <QueryClientProvider client={client}>
        <AuthenticatedWorkspace
          announce={() => undefined}
          offline
          webMcpEnabled={false}
          bootstrap={{
            ...bootstrap,
            trips: [{ ...trips[0], id: trip.id }],
            selected: { ...selected, trip },
          }}
        />
      </QueryClientProvider>
    </I18nProvider>,
  );
  try {
    const queuedEdit = await view.findByRole("button", { name: "Edit draft" });
    await user.click(view.getByRole("button", { name: "Dinner" }));
    expect(queuedEdit).toBeDisabled();
    await user.type(view.getByLabelText("Description"), " changed");
    expect(view.queryByRole("button", { name: "Overview" })).toBeNull();
    expect(queuedEdit).toBeDisabled();
    await user.click(view.getAllByRole("button", { name: "Cancel" })[0]);
    await user.click(view.getByRole("button", { name: "Discard draft" }));
    await waitFor(() => expect(queuedEdit).toBeEnabled());
    await user.click(queuedEdit);
    const queuedDescription = await view.findByLabelText("Description");
    expect(queuedDescription).toHaveValue("Queued lunch");
    expect(view.queryByRole("button", { name: "Dinner" })).toBeNull();
    await user.type(queuedDescription, " updated");
    expect(view.queryByRole("button", { name: "Overview" })).toBeNull();
  } finally {
    view.unmount();
    client.clear();
  }
});

test("recent expenses open the editor and expense rows edit from non-title cells", async () => {
  const trip = {
    ...selected.trip,
    participants: [
      ...selected.trip.participants,
      { id: "participant_2", name: "Bob" },
    ],
    expenses: [
      {
        id: "dinner",
        version: 1,
        amountMinor: 100,
        currency: "TWD" as const,
        description: "Dinner",
        expenseDate: "2026-09-26",
        createdAt: "2026-09-26T00:00:00Z",
        paidById: "participant_1",
        participantIds: ["participant_1", "participant_2"],
        receiptUrl: "/receipt.png",
      },
    ],
  };
  window.history.replaceState({}, "", `/?trip=${trip.id}`);
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const user = userEvent.setup();
  const view = render(
    <I18nProvider initialLocale="en">
      <QueryClientProvider client={client}>
        <AuthenticatedWorkspace
          announce={() => undefined}
          offline
          webMcpEnabled={false}
          bootstrap={{ ...bootstrap, selected: { ...selected, trip } }}
        />
      </QueryClientProvider>
    </I18nProvider>,
  );
  try {
    const recent = view.getByRole("region", { name: "Recent expenses" });
    await user.click(within(recent).getByText("NT$100"));
    expect(window.location.search).toContain("view=expenses");
    expect(view.getByLabelText("Description")).toHaveValue("Dinner");
    await user.click(view.getAllByRole("button", { name: "Cancel" })[0]);
    const row = view.getByRole("row", { name: /Dinner/ });
    await user.click(within(row).getByText("Alice"));
    expect(view.getByLabelText("Description")).toHaveValue("Dinner");
    await user.click(view.getAllByRole("button", { name: "Cancel" })[0]);
    await waitFor(() =>
      expect(view.queryByLabelText("Description")).toBeNull(),
    );
    await user.click(view.getByRole("button", { name: "Columns" }));
    await user.click(view.getByRole("checkbox", { name: "Receipt" }));
    await user.click(
      view.getByRole("button", { name: "View receipt for Dinner" }),
    );
    const dialog = view.getByRole("dialog", { name: "Receipt for “Dinner”" });
    expect(dialog).toBeVisible();
    await user.click(
      within(dialog).getByRole("heading", { name: "Receipt for “Dinner”" }),
    );
    expect(dialog).toBeVisible();
    await user.click(
      within(dialog).getByText("Click the image or press Esc to close."),
    );
    expect(dialog).toBeVisible();
    expect(view.queryByLabelText("Description")).toBeNull();
  } finally {
    view.unmount();
    client.clear();
  }
});

test("closing a queued draft does not reopen a canceled overview expense", async () => {
  const trip = {
    ...selected.trip,
    id: "trip_overview_queued",
    participants: [
      ...selected.trip.participants,
      { id: "participant_2", name: "Bob" },
    ],
    expenses: [
      {
        id: "dinner",
        version: 1,
        amountMinor: 100,
        currency: "TWD" as const,
        description: "Dinner",
        expenseDate: "2026-09-26",
        createdAt: "2026-09-26T00:00:00Z",
        paidById: "participant_1",
        participantIds: ["participant_1", "participant_2"],
      },
    ],
  };
  await queueExpense("user_1", trip.id, {
    amount: "200",
    currency: "TWD",
    description: "Queued lunch",
    expenseDate: "2026-09-26",
    paidById: "participant_1",
    participantIds: ["participant_1", "participant_2"],
    category: "其他",
    tags: "",
    splitMode: "equal",
    splitValues: {},
  });
  window.history.replaceState({}, "", `/?trip=${trip.id}`);
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const user = userEvent.setup();
  const view = render(
    <I18nProvider initialLocale="en">
      <QueryClientProvider client={client}>
        <AuthenticatedWorkspace
          announce={() => undefined}
          offline
          webMcpEnabled={false}
          bootstrap={{
            ...bootstrap,
            trips: [{ ...trips[0], id: trip.id }],
            selected: { ...selected, trip },
          }}
        />
      </QueryClientProvider>
    </I18nProvider>,
  );
  try {
    const recent = view.getByRole("region", { name: "Recent expenses" });
    await user.click(within(recent).getByText("NT$100"));
    expect(view.getByLabelText("Description")).toHaveValue("Dinner");
    await user.click(view.getAllByRole("button", { name: "Cancel" })[0]);
    const queuedEdit = view.getByRole("button", { name: "Edit draft" });
    await waitFor(() => expect(queuedEdit).toBeEnabled());
    await user.click(queuedEdit);
    expect(await view.findByLabelText("Description")).toHaveValue(
      "Queued lunch",
    );
    await user.click(view.getAllByRole("button", { name: "Cancel" })[0]);
    await waitFor(() =>
      expect(view.queryByLabelText("Description")).toBeNull(),
    );
    expect(view.getByRole("button", { name: "Dinner" })).toBeVisible();
  } finally {
    view.unmount();
    client.clear();
  }
});

test("sidebar trip switching confirms queued edits made while the destination loads", async () => {
  const trip = {
    ...selected.trip,
    id: "trip_queued_switch",
    participants: [
      ...selected.trip.participants,
      { id: "participant_2", name: "Bob" },
    ],
  };
  await queueExpense("user_1", trip.id, {
    amount: "100",
    currency: "TWD",
    description: "Pending draft",
    expenseDate: "2026-09-26",
    paidById: "participant_1",
    participantIds: ["participant_1", "participant_2"],
    category: "其他",
    tags: "",
    splitMode: "equal",
    splitValues: {},
  });
  window.history.replaceState({}, "", `/?trip=${trip.id}&view=expenses`);
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  let finish: ((response: Response) => void) | undefined;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const fetcher = vi.fn(async (path: string) => {
    if (path === "/api/trips/trip_2") return pending;
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal("fetch", fetcher);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const user = userEvent.setup();
  const view = render(
    <I18nProvider initialLocale="en">
      <QueryClientProvider client={client}>
        <AuthenticatedWorkspace
          announce={() => undefined}
          offline
          webMcpEnabled={false}
          bootstrap={{
            ...bootstrap,
            trips: [{ ...trips[0], id: trip.id }, trips[1]],
            selected: { ...selected, trip },
          }}
        />
      </QueryClientProvider>
    </I18nProvider>,
  );
  try {
    await user.click(await view.findByRole("button", { name: "Edit draft" }));
    const description = await view.findByLabelText("Description");
    const destination = view.getByRole("button", { name: /第二個群組/ });
    await user.click(destination);
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    await user.type(description, " changed");
    finish?.(
      Response.json({
        ...selected,
        trip: { ...selected.trip, id: "trip_2", name: "第二個群組" },
      }),
    );
    const discard = await view.findByRole("dialog", {
      name: "Discard this draft?",
    });
    expect(description).toHaveValue("Pending draft changed");
    expect(window.location.search).toContain(`trip=${trip.id}`);
    await user.click(within(discard).getByRole("button", { name: "Cancel" }));
    expect(description).toHaveValue("Pending draft changed");
    await user.click(destination);
    await user.click(
      within(
        await view.findByRole("dialog", { name: "Discard this draft?" }),
      ).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() =>
      expect(window.location.search).toContain("trip=trip_2"),
    );
  } finally {
    view.unmount();
    client.clear();
  }
});

test("a signed-in account can find retained drafts even with no accessible groups", async () => {
  await queueExpense("user_1", "removed-group", {
    amount: "100",
    currency: "TWD",
    description: "Unreachable draft",
    expenseDate: "2026-09-26",
    paidById: "participant_1",
    participantIds: ["participant_1"],
    category: "其他",
    tags: "",
    splitMode: "equal",
    splitValues: {},
  });
  window.history.replaceState({}, "", "/");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const view = render(
    <I18nProvider initialLocale="en">
      <QueryClientProvider client={client}>
        <AuthenticatedWorkspace
          announce={() => undefined}
          offline
          webMcpEnabled={false}
          bootstrap={{ ...bootstrap, selected: null, trips: [] }}
        />
      </QueryClientProvider>
    </I18nProvider>,
  );
  try {
    expect(
      await view.findByRole("region", {
        name: "Drafts from unavailable groups",
      }),
    ).toHaveTextContent("Unreachable draft");
  } finally {
    view.unmount();
    client.clear();
  }
});

test("preserves expense grouping across workspace navigation", async () => {
  window.history.replaceState({}, "", "/?trip=trip_1&view=expenses");
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      throw new Error(`Unexpected request: ${String(input)}`);
    }),
  );
  const selectedWithExpenses: TripPayload = {
    ...selected,
    trip: {
      ...selected.trip,
      expenses: [
        {
          amountMinor: 300,
          createdAt: "2026-09-19T00:00:00.000Z",
          currency: "TWD",
          description: "Dinner",
          expenseDate: "2026-09-19",
          id: "dinner",
          paidById: "participant_1",
          participantIds: ["participant_1", "participant_2"],
        },
        {
          amountMinor: 200,
          createdAt: "2026-09-20T00:00:00.000Z",
          currency: "TWD",
          description: "Lunch",
          expenseDate: "2026-09-20",
          id: "lunch",
          paidById: "participant_2",
          participantIds: ["participant_1", "participant_2"],
        },
      ],
      participants: [
        ...selected.trip.participants,
        { id: "participant_2", name: "Bob" },
      ],
    },
  };
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  const user = userEvent.setup();
  const view = render(
    <I18nProvider initialLocale="en">
      <QueryClientProvider client={client}>
        <AuthenticatedWorkspace
          announce={() => undefined}
          bootstrap={{ ...bootstrap, selected: selectedWithExpenses }}
          offline={false}
        />
      </QueryClientProvider>
    </I18nProvider>,
  );

  await user.selectOptions(
    await view.findByRole("combobox", { name: "Group by" }),
    "date",
  );
  expect(
    view.getByRole("heading", { level: 3, name: "2026-09-20" }),
  ).toBeVisible();

  await user.click(view.getByRole("button", { name: "Overview" }));
  await user.click(view.getByRole("button", { name: "Expenses" }));

  expect(await view.findByRole("combobox", { name: "Group by" })).toHaveValue(
    "date",
  );
  expect(
    view.getByRole("heading", { level: 3, name: "2026-09-20" }),
  ).toBeVisible();
  view.unmount();
  client.clear();
});

test("guest mutations update the trip summary without loading the account collection", async () => {
  window.history.replaceState({}, "", `/share/${"x".repeat(43)}?view=people`);
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  const fetcher = vi.fn(async (path: string) => {
    if (path === "/api/trips/trip_1/participants")
      return Response.json({
        ...selected,
        currentUserRole: "editor",
        trip: {
          ...selected.trip,
          participants: [
            ...selected.trip.participants,
            { id: "participant_2", name: "Bob" },
          ],
          expenses: [
            {
              id: "expense_1",
              description: "Lunch",
              amountMinor: 100,
              currency: "TWD",
              expenseDate: "2026-09-20",
              createdAt: "2026-09-20T00:00:00.000Z",
              paidById: "participant_1",
              participantIds: ["participant_1", "participant_2"],
            },
          ],
        },
      });
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal("fetch", fetcher);
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  const view = render(
    <I18nProvider initialLocale="en">
      <QueryClientProvider client={client}>
        <AuthenticatedWorkspace
          announce={() => undefined}
          bootstrap={{
            ...bootstrap,
            guestShare: true,
            selected: { ...selected, currentUserRole: "editor" },
            trips: [trips[0]],
            user: null,
          }}
          guestShare
          offline={false}
        />
      </QueryClientProvider>
    </I18nProvider>,
  );
  const user = userEvent.setup();
  await user.click(view.getByRole("button", { name: "Add person" }));
  await user.type(await view.findByLabelText("Person's name"), "Bob");
  await user.click(view.getByRole("button", { name: "Add person" }));
  await waitFor(() =>
    expect(
      client.getQueryData<{ trips: TripSummary[] }>([
        "trips",
        "share",
        "trip_1",
      ])?.trips[0],
    ).toMatchObject({ participantCount: 2, expenseCount: 1 }),
  );
  expect(fetcher).toHaveBeenCalledTimes(1);
  view.unmount();
  client.clear();
});

test("switching locale clears a group-switch error from the previous locale", async () => {
  window.history.replaceState({}, "", "/?trip=trip_1");
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith("/api/trips/trip_2")) {
        return Response.json({ error: "找不到旅行" }, { status: 404 });
      }
      throw new Error(`Unexpected request: ${String(input)}`);
    }),
  );
  const user = userEvent.setup();
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  const view = render(
    <I18nProvider initialLocale="zh-TW">
      <SwitchToEnglish />
      <QueryClientProvider client={client}>
        <AuthenticatedWorkspace
          announce={() => undefined}
          bootstrap={bootstrap}
          offline={false}
        />
      </QueryClientProvider>
    </I18nProvider>,
  );

  await user.click(view.getByRole("button", { name: /第二個群組/ }));
  expect(await view.findByRole("alert")).toHaveTextContent("找不到旅行");

  await user.click(view.getByRole("button", { name: "Switch to English" }));

  expect(view.queryByRole("alert")).toBeNull();
  view.unmount();
  client.clear();
});
