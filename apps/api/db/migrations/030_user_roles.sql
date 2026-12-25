ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'
  CHECK (role IN ('admin', 'user'));

UPDATE users SET role = 'admin'
WHERE id = (
  SELECT id FROM users
  WHERE NOT EXISTS (SELECT 1 FROM trip_share_links WHERE guest_user_id = users.id)
  ORDER BY created_at, id
  LIMIT 1
);

CREATE UNIQUE INDEX users_single_admin_idx ON users (role) WHERE role = 'admin';
