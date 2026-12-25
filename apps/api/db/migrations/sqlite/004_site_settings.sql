CREATE TABLE site_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  public_registration_enabled INTEGER NOT NULL DEFAULT 1
    CHECK (public_registration_enabled IN (0, 1))
);

INSERT INTO site_settings (id) VALUES (1);
