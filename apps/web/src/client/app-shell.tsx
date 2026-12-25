import { GlobeIcon as WifiOff } from "@radix-ui/react-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { version } from "../../package.json";
import { AccountMenu } from "./account-menu.js";
import { AccountSettingsPage } from "./account-settings-page.js";
import { type AppBootstrap, fetchAppBootstrap } from "./app-bootstrap.js";
import {
  AuthScreen,
  type LoginCredentials,
  type RegisterCredentials,
} from "./auth-screen.js";
import {
  ApiResponseError,
  api,
  type TripPayload,
  type User,
} from "./client-support.js";
import { DeviceAuthorization } from "./device-authorization.js";
import { useI18n } from "./i18n.js";
import {
  authenticateWithPasskey,
  clearPendingPasskeySignup,
  createAccountWithPasskey,
  pendingPasskeySignupChallengeId,
  supportsPasskeys,
} from "./passkeys.js";
import { SiteAdministration } from "./site-administration.js";
import {
  type AccountPage,
  readAccountPage,
  withoutAccountPage,
  writeAccountPage,
} from "./url-state.js";
import { AuthenticatedWorkspace } from "./workspace/authenticated-workspace.js";
import { ReadonlyWorkspace } from "./workspace/readonly-workspace.js";
import {
  accountSettingsSourceKey,
  blockHistory,
  getHistorySnapshot,
  subscribeHistory,
  tryWriteHistoryLocation,
  writeHistoryLocation,
} from "./workspace-history.js";

function updateCollaboratorUsername(
  payload: TripPayload | null,
  user: User,
): TripPayload | null {
  if (!payload?.collaborators) return payload;
  return {
    ...payload,
    collaborators: payload.collaborators.map((collaborator) =>
      collaborator.userId === user.id
        ? { ...collaborator, username: user.username }
        : collaborator,
    ),
  };
}

const accountSettingsHistoryStateKey = "otterAccountSettings";

function isAccountSettingsHistoryEntry(state: unknown): boolean {
  return (
    typeof state === "object" &&
    state !== null &&
    Reflect.get(state, accountSettingsHistoryStateKey) === true
  );
}

function LoadingScreen() {
  const { messages } = useI18n();
  return (
    <section
      className="grid gap-4 lg:grid-cols-[18rem_1fr]"
      aria-label={messages.loading}
    >
      <Skeleton className="h-72 rounded-2xl" />
      <div className="space-y-4">
        <Skeleton className="h-36 rounded-2xl" />
        <Skeleton className="h-96 rounded-2xl" />
      </div>
    </section>
  );
}

export function AppShell() {
  const queryClient = useQueryClient();
  const { locale, messages } = useI18n();
  const previousLocale = useRef(locale);
  const [offline, setOffline] = useState(!navigator.onLine);
  const [accountPage, setAccountPage] = useState(() =>
    readAccountPage(new URL(getHistorySnapshot().url)),
  );
  const [accountSettingsMutationActive, setAccountSettingsMutationActive] =
    useState(false);
  const [updatingUsername, setUpdatingUsername] = useState(false);
  const accountButtonRef = useRef<HTMLButtonElement>(null);
  const restoreAccountFocus = useRef(!!accountPage);
  const workspaceScrollPosition = useRef<number | null>(null);
  const [lastBootstrap, setLastBootstrap] = useState<AppBootstrap | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [authAction, setAuthAction] = useState("");
  const [sessionEnded, setSessionEnded] = useState(false);
  const [authError, setAuthError] = useState<{
    login?: string;
    register?: string;
  }>({});

  useEffect(() => {
    if (previousLocale.current === locale) return;
    previousLocale.current = locale;
    setAuthError({});
  }, [locale]);
  const bootstrapLocation = withoutAccountPage(new URL(window.location.href));
  const bootstrapQueryKey = [
    "app-bootstrap",
    bootstrapLocation.pathname,
    bootstrapLocation.search,
  ] as const;
  const bootstrap = useQuery({
    queryFn: () =>
      fetchAppBootstrap(bootstrapLocation.pathname, bootstrapLocation.search),
    queryKey: bootstrapQueryKey,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const announce = useCallback((message: string) => {
    setAnnouncement("");
    requestAnimationFrame(() => setAnnouncement(message));
  }, []);

  useEffect(() => {
    if (bootstrap.data) setLastBootstrap(bootstrap.data);
  }, [bootstrap.data]);

  useEffect(() => {
    if (!announcement) return;
    const timer = window.setTimeout(() => setAnnouncement(""), 4_500);
    return () => window.clearTimeout(timer);
  }, [announcement]);

  useEffect(() => {
    const sync = () => setOffline(!navigator.onLine);
    window.addEventListener("online", sync);
    window.addEventListener("offline", sync);
    return () => {
      window.removeEventListener("online", sync);
      window.removeEventListener("offline", sync);
    };
  }, []);

  useEffect(() => {
    const sync = () => {
      const current = new URL(getHistorySnapshot().url);
      const page = readAccountPage(current);
      setAccountPage((previous) => {
        if (page && !previous) {
          workspaceScrollPosition.current = window.scrollY;
        }
        return page;
      });
    };
    const unsubscribe = subscribeHistory(sync);
    const unblock = blockHistory(
      (next) =>
        !accountSettingsMutationActive ||
        readAccountPage(new URL(next.url)) === accountPage,
    );
    return () => {
      unsubscribe();
      unblock();
    };
  }, [accountPage, accountSettingsMutationActive]);

  useEffect(() => {
    if (!accountSettingsMutationActive) return;
    const preventUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", preventUnload);
    return () => window.removeEventListener("beforeunload", preventUnload);
  }, [accountSettingsMutationActive]);

  useEffect(() => {
    if (accountPage) {
      restoreAccountFocus.current = true;
      return;
    }
    if (!restoreAccountFocus.current) return;
    restoreAccountFocus.current = false;
    const scrollPosition = workspaceScrollPosition.current;
    workspaceScrollPosition.current = null;
    const frame = requestAnimationFrame(() => {
      accountButtonRef.current?.focus({ preventScroll: true });
      if (scrollPosition !== null) {
        window.scrollTo({ behavior: "instant", top: scrollPosition });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [accountPage]);

  function openAccountPage(page: AccountPage) {
    if (accountPage === page || accountSettingsMutationActive) return false;
    const target = writeAccountPage(new URL(window.location.href), page);
    // Account pages share one history entry above the current workspace.
    return tryWriteHistoryLocation(
      target,
      accountPage
        ? { replace: true }
        : {
            state: {
              [accountSettingsHistoryStateKey]: true,
              [accountSettingsSourceKey]: getHistorySnapshot().entry.key,
            },
          },
    );
  }

  function closeAccountPage() {
    if (accountSettingsMutationActive) return;
    if (isAccountSettingsHistoryEntry(window.history.state)) {
      window.history.back();
      return;
    }
    writeHistoryLocation(
      writeAccountPage(new URL(window.location.href), null),
      {
        replace: true,
      },
    );
  }

  function handleClosedRegistration(error: unknown) {
    if (
      !(error instanceof ApiResponseError) ||
      error.code !== "registration_closed"
    )
      return false;
    queryClient.setQueryData<AppBootstrap>(
      bootstrapQueryKey,
      (data) => data && { ...data, publicRegistrationEnabled: false },
    );
    return true;
  }

  async function completeAuth(
    path: "/api/auth/login" | "/api/auth/register",
    credentials: LoginCredentials | RegisterCredentials,
  ) {
    const target = path.endsWith("login") ? "login" : "register";
    const challengeId =
      target === "register"
        ? pendingPasskeySignupChallengeId(credentials.username)
        : undefined;
    setAuthAction(target);
    setAuthError({});
    try {
      await api<{ user: User }>(path, {
        body: JSON.stringify(
          challengeId ? { ...credentials, challengeId } : credentials,
        ),
        method: "POST",
      });
      if (target === "register")
        clearPendingPasskeySignup(credentials.username);
      queryClient.clear();
      const result = await bootstrap.refetch();
      if (result.data?.user) setSessionEnded(false);
      announce(
        target === "login" ? messages.signedIn : messages.accountCreated,
      );
    } catch (error) {
      if (target === "register" && handleClosedRegistration(error)) return;
      setAuthError({
        [target]:
          error instanceof Error
            ? error.message
            : messages.unableToAuthenticate,
      });
    } finally {
      setAuthAction("");
    }
  }

  async function completePasskeyLogin() {
    setAuthAction("passkey");
    setAuthError({});
    try {
      await authenticateWithPasskey();
      queryClient.clear();
      const result = await bootstrap.refetch();
      if (result.data?.user) setSessionEnded(false);
      announce(messages.signedIn);
    } catch {
      setAuthError({ login: messages.unableToSignInWithAPasskey });
    } finally {
      setAuthAction("");
    }
  }

  async function completePasskeyRegistration(username: string) {
    setAuthAction("passkey-register");
    setAuthError({});
    try {
      await createAccountWithPasskey(username);
      queryClient.clear();
      const result = await bootstrap.refetch();
      if (result.data?.user) setSessionEnded(false);
      announce(messages.accountCreated);
    } catch (error) {
      if (handleClosedRegistration(error)) return;
      setAuthError({
        register:
          error instanceof ApiResponseError
            ? error.message
            : messages.unableToCreateAccountWithAPasskey,
      });
    } finally {
      setAuthAction("");
    }
  }

  async function updateUsername(username: string) {
    setUpdatingUsername(true);
    const response = await api<{ user: User }>("/api/me", {
      body: JSON.stringify({ username }),
      method: "PATCH",
    }).finally(() => setUpdatingUsername(false));
    const updateBootstrap = (current: AppBootstrap | undefined) =>
      current
        ? {
            ...current,
            selected: updateCollaboratorUsername(
              current.selected,
              response.user,
            ),
            user: response.user,
          }
        : current;
    queryClient.setQueryData<AppBootstrap>(bootstrapQueryKey, updateBootstrap);
    setLastBootstrap(
      (current) => updateBootstrap(current ?? undefined) ?? null,
    );
    queryClient.setQueriesData<TripPayload>(
      { queryKey: ["trip"] },
      (current) =>
        updateCollaboratorUsername(current ?? null, response.user) ?? undefined,
    );
    announce(messages.usernameUpdated);
  }

  async function logout() {
    setAuthAction("logout");
    try {
      await api<{ ok: true }>("/api/auth/logout", { method: "POST" });
      setSessionEnded(true);
      restoreAccountFocus.current = false;
      setAccountPage(null);
      queryClient.clear();
      writeHistoryLocation("/", { replace: true });
      await bootstrap.refetch();
      announce(messages.signedOut);
    } catch (error) {
      announce(
        messages.signOutFailedMessage({
          message:
            error instanceof Error
              ? error.message
              : messages.pleaseTryAgainLater,
        }),
      );
    } finally {
      setAuthAction("");
    }
  }

  const appData = bootstrap.data ?? lastBootstrap;
  let body: ReactNode;
  if (bootstrap.isPending && !appData) body = <LoadingScreen />;
  else if (bootstrap.isError && !appData) {
    body = (
      <section className="surface empty-state">
        <h2>{messages.unableToLoadOtter}</h2>
        <p>
          {bootstrap.error instanceof Error
            ? bootstrap.error.message
            : messages.loadingFailed}
        </p>
        <Button onClick={() => void bootstrap.refetch()}>
          {messages.reload}
        </Button>
      </section>
    );
  } else if (appData?.readonlyShare && appData.selected) {
    body = <ReadonlyWorkspace payload={appData.selected} />;
  } else if (appData?.guestShare && appData.selected) {
    body = (
      <AuthenticatedWorkspace
        announce={announce}
        bootstrap={appData}
        guestShare
        offline={offline}
        webMcpEnabled={false}
      />
    );
  } else if (appData?.user && !sessionEnded) {
    const authenticatedBody =
      window.location.pathname === "/device" ? (
        <DeviceAuthorization
          initialCode={
            new URLSearchParams(window.location.search).get("code") ?? ""
          }
        />
      ) : (
        <AuthenticatedWorkspace
          announce={announce}
          bootstrap={appData}
          offline={offline}
          webMcpEnabled={
            !sessionEnded && !accountPage && authAction !== "logout"
          }
        />
      );
    body = (
      <>
        {accountPage === "settings" ? (
          <AccountSettingsPage
            offline={offline}
            onClose={closeAccountPage}
            onMutationChange={setAccountSettingsMutationActive}
            onUpdate={updateUsername}
            user={appData.user}
          />
        ) : accountPage ? (
          <SiteAdministration
            page={accountPage}
            user={appData.user}
            onClose={closeAccountPage}
            onNavigate={openAccountPage}
            onMutationChange={setAccountSettingsMutationActive}
            saving={accountSettingsMutationActive}
            offline={offline}
          />
        ) : null}
        <div hidden={!!accountPage}>{authenticatedBody}</div>
      </>
    );
  } else {
    body = (
      <>
        {appData?.pendingShare ? (
          <p className="surface mb-4 p-4" role="status">
            {appData.publicRegistrationEnabled === false
              ? messages.signInOnlyToEditSharedGroup({
                  name: appData.pendingShare,
                })
              : messages.signInToEditSharedGroup({
                  name: appData.pendingShare,
                })}
          </p>
        ) : null}
        <AuthScreen
          busyAction={authAction}
          devLoginCredentials={appData?.devLoginCredentials}
          loginError={authError.login}
          onLogin={(credentials) =>
            completeAuth("/api/auth/login", credentials)
          }
          onPasskeyLogin={completePasskeyLogin}
          onPasskeyRegister={completePasskeyRegistration}
          onRegister={(credentials) =>
            completeAuth("/api/auth/register", credentials)
          }
          passkeySupported={supportsPasskeys()}
          publicRegistrationEnabled={
            bootstrap.data?.user === null
              ? bootstrap.data.publicRegistrationEnabled
              : null
          }
          registerError={authError.register}
        />
      </>
    );
  }

  return (
    <>
      <a className="skip-link" href="#main-content">
        {messages.skipToMainContent}
      </a>
      <div className="app-shell">
        <header className="app-header">
          <a
            className="brand-row no-underline"
            href="/"
            aria-label={messages.otterHome}
            onClick={(event) => {
              if (accountSettingsMutationActive) event.preventDefault();
            }}
          >
            <img
              className="brand-mark"
              src="/icon.svg"
              alt=""
              width={44}
              height={44}
            />
            <div>
              <div className="brand-title">
                <h1 className="brand-name">otter</h1>
                <span className="app-version">v{version}</span>
              </div>
              <span className="brand-tagline">
                {messages.travelTogetherSplitExpensesEasily}
              </span>
            </div>
          </a>
          <div className="user-menu">
            {appData?.user && !sessionEnded ? (
              <AccountMenu
                ref={accountButtonRef}
                accountPage={accountPage}
                onOpenAccountPage={openAccountPage}
                onSignOut={logout}
                accountActionsDisabled={
                  offline ||
                  updatingUsername ||
                  accountSettingsMutationActive ||
                  authAction === "logout"
                }
                signingOut={authAction === "logout"}
                user={appData.user}
              />
            ) : (
              <span className="header-note">
                {messages.goodFriendsSplitExpensesWell}
              </span>
            )}
          </div>
        </header>
        {offline ? (
          <div className="offline-banner" role="status">
            <WifiOff aria-hidden="true" />
            {appData?.user && !appData.guestShare
              ? messages.offlineQueueBanner
              : messages.youAreOfflineLoadedDataIsAvailableButEditingRequiresAConnection}
          </div>
        ) : null}
        {announcement ? (
          <p
            className="status-toast"
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            {announcement}
          </p>
        ) : null}
        <main id="main-content" tabIndex={-1}>
          {body}
        </main>
      </div>
    </>
  );
}
