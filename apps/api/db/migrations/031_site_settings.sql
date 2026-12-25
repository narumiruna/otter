CREATE TABLE site_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  public_registration_enabled BOOLEAN NOT NULL DEFAULT TRUE
);

INSERT INTO site_settings (id) VALUES (1);
