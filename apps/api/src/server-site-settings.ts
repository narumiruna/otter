import type { SiteSettings } from "@narumitw/otter-contracts";
import type { Queryable } from "./database.js";

type SettingsRow = { public_registration_enabled: boolean };
type Access = "read" | "lock";

export async function readSiteSettings(
  db: Queryable,
  access: Access = "read",
): Promise<SiteSettings> {
  // Hold a shared row lock until the signup commits. A settings UPDATE must
  // wait for these readers. SQLite already serializes write transactions.
  const lock = access === "lock" && db.dialect !== "sqlite" ? " FOR SHARE" : "";
  const { rows } = await db.query<SettingsRow>(
    `SELECT public_registration_enabled FROM site_settings WHERE id = 1${lock}`,
  );
  return { publicRegistrationEnabled: rows[0].public_registration_enabled };
}

export async function updateSiteSettings(
  db: Queryable,
  settings: SiteSettings,
): Promise<SiteSettings> {
  const { rows } = await db.query<SettingsRow>(
    `UPDATE site_settings SET public_registration_enabled = $1
     WHERE id = 1 RETURNING public_registration_enabled`,
    [settings.publicRegistrationEnabled],
  );
  return { publicRegistrationEnabled: rows[0].public_registration_enabled };
}

export class RegistrationClosedError extends Error {}

export async function requirePublicRegistration(db: Queryable, access: Access) {
  if (!(await readSiteSettings(db, access)).publicRegistrationEnabled)
    throw new RegistrationClosedError();
}
