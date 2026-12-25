import type { SiteSettings, User } from "@narumitw/otter-contracts";
import {
  ArrowLeftIcon,
  CheckCircledIcon,
  GearIcon,
  InfoCircledIcon,
  PersonIcon,
} from "@radix-ui/react-icons";
import { Switch } from "@radix-ui/themes";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { AdminUsersPage } from "./admin-users-page.js";
import { ApiResponseError, api } from "./client-support.js";
import { useI18n } from "./i18n.js";
import type { AdminPage } from "./url-state.js";
import { ConfirmDialog } from "./workspace/workspace-ui.js";

type SettingsProps = {
  offline: boolean;
  saving: boolean;
  onMutationChange: (active: boolean) => void;
};

export function SiteAdministration({
  page,
  user,
  onClose,
  onNavigate,
  ...settings
}: SettingsProps & {
  page: AdminPage;
  user: User;
  onClose: () => void;
  onNavigate: (page: AdminPage) => void;
}) {
  const { messages } = useI18n();
  const sections = [
    { id: "admin", title: messages.siteSettings, Icon: GearIcon },
    { id: "users", title: messages.allUsers, Icon: PersonIcon },
  ] as const;
  return (
    <section className="site-admin" aria-label={messages.siteAdministration}>
      <Button variant="ghost" onClick={onClose} disabled={settings.saving}>
        <ArrowLeftIcon aria-hidden="true" />
        {messages.backToGroups}
      </Button>
      {user.role !== "admin" ? (
        <p role="alert">{messages.adminOnly}</p>
      ) : (
        <div className="site-admin-layout">
          <nav aria-label={messages.siteAdministration}>
            <span>{messages.siteAdministration}</span>
            {sections.map(({ id, title, Icon }) => (
              <Button
                key={id}
                variant={page === id ? "secondary" : "ghost"}
                aria-current={page === id ? "page" : undefined}
                disabled={settings.saving}
                onClick={() => onNavigate(id)}
              >
                <Icon aria-hidden="true" />
                {title}
              </Button>
            ))}
            <select
              aria-label={messages.siteAdministration}
              className="form-control"
              value={page}
              disabled={settings.saving}
              onChange={(event) => {
                const target = event.target.value;
                if (target === "admin" || target === "users")
                  onNavigate(target);
              }}
            >
              {sections.map(({ id, title }) => (
                <option key={id} value={id}>
                  {title}
                </option>
              ))}
            </select>
          </nav>
          {page === "users" ? (
            <AdminUsersPage user={user} />
          ) : (
            <SiteSettingsPanel {...settings} />
          )}
        </div>
      )}
    </section>
  );
}

const settingsKey = ["site-settings"] as const;

function SiteSettingsPanel({
  offline,
  saving,
  onMutationChange,
}: SettingsProps) {
  const { messages } = useI18n();
  const heading = useRef<HTMLHeadingElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const [confirm, setConfirm] = useState(false);
  const [result, setResult] = useState<"saved" | "failed" | "denied" | null>(
    null,
  );
  const client = useQueryClient();
  const query = useQuery({
    queryKey: settingsKey,
    queryFn: async ({ signal }) => {
      const config = await api<SiteSettings>("/api/config", { signal });
      if (typeof config.publicRegistrationEnabled !== "boolean")
        throw new Error(messages.siteSettingsLoadFailed);
      return config.publicRegistrationEnabled;
    },
    networkMode: "always",
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: !saving && !confirm,
    refetchOnReconnect: !saving && !confirm,
  });
  useEffect(() => {
    const frame = requestAnimationFrame(() => heading.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    if (offline && !saving) setConfirm(false);
  }, [offline, saving]);

  async function save(publicRegistrationEnabled: boolean) {
    if (saving || offline) return;
    onMutationChange(true);
    setResult(null);
    try {
      const saved = await api<SiteSettings>("/api/admin/settings", {
        method: "PATCH",
        body: JSON.stringify({ publicRegistrationEnabled }),
      });
      if (saved.publicRegistrationEnabled !== publicRegistrationEnabled)
        throw new Error(messages.siteSettingsSaveFailed);
      client.setQueryData(settingsKey, saved.publicRegistrationEnabled);
      setResult("saved");
    } catch (error) {
      if (
        error instanceof ApiResponseError &&
        (error.status === 401 || error.status === 403)
      ) {
        setResult("denied");
      } else {
        setResult("failed");
        // The write may have committed before the connection failed.
        await query.refetch();
      }
    } finally {
      onMutationChange(false);
    }
  }

  return (
    <section className="site-settings" aria-labelledby="site-settings-title">
      <header className="account-settings-header">
        <h2 id="site-settings-title" ref={heading} tabIndex={-1}>
          {messages.siteSettings}
        </h2>
      </header>
      {result === "denied" ? (
        <p role="alert">{messages.adminOnly}</p>
      ) : query.isError ? (
        <div className="surface" role="alert">
          <p>{messages.siteSettingsLoadFailed}</p>
          <Button
            variant="outline"
            onClick={() => void query.refetch()}
            disabled={offline}
          >
            {messages.reload}
          </Button>
        </div>
      ) : query.isPending ? (
        <p role="status">{messages.loading}</p>
      ) : (
        <>
          <div className="surface site-registration" aria-busy={saving}>
            <div className="site-registration-control">
              <label htmlFor="public-registration">
                {messages.allowPublicRegistration}
              </label>
              <div>
                <span>
                  {query.data
                    ? messages.registrationOn
                    : messages.registrationOff}
                </span>
                <Switch
                  ref={toggle}
                  id="public-registration"
                  aria-describedby="registration-description"
                  size="3"
                  checked={query.data}
                  disabled={offline}
                  aria-disabled={saving || query.isFetching || offline}
                  onCheckedChange={(enabled) => {
                    if (saving || offline || query.isFetching) return;
                    if (enabled) void save(true);
                    else setConfirm(true);
                  }}
                />
              </div>
              <p id="registration-description">
                {messages.publicRegistrationDescription}
              </p>
            </div>
            <p className="site-registration-note">
              <InfoCircledIcon aria-hidden="true" />
              {messages.registrationUnaffected}
            </p>
          </div>
          {result === "failed" ? (
            <p role="alert">{messages.siteSettingsSaveFailed}</p>
          ) : (
            <p role="status">
              {saving ? (
                messages.applying
              ) : result === "saved" ? (
                <>
                  <CheckCircledIcon aria-hidden="true" />
                  {messages.siteSettingsSaved}
                </>
              ) : null}
            </p>
          )}
        </>
      )}
      <ConfirmDialog
        title={messages.closeRegistrationTitle}
        description={`${messages.closeRegistrationDetail} ${messages.registrationUnaffected}`}
        confirmLabel={messages.closeRegistration}
        onConfirm={() => save(false)}
        open={confirm}
        onOpenChange={setConfirm}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (toggle.current && !toggle.current.disabled)
            toggle.current.focus();
          else heading.current?.focus();
        }}
      />
    </section>
  );
}
