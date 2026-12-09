-- An account is one identity on this server. Devices and passkeys belong to it.
-- Someone invited to an album gets an account for that invitation alone.
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  is_owner INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- One row per signed-in device. Only a hash of the device secret is stored.
CREATE TABLE sessions (
  secret_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  device_name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX sessions_account ON sessions(account_id);

CREATE TABLE passkeys (
  credential_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE challenges (
  id TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  account_id TEXT,
  expires_at INTEGER NOT NULL
);

CREATE TABLE albums (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  house_rules TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

-- A child has a birthday (YYYY-MM-DD) or, before they are born, a due date (YYYY-MM or YYYY-MM-DD).
CREATE TABLE children (
  id TEXT PRIMARY KEY,
  album_id TEXT NOT NULL REFERENCES albums(id),
  nickname TEXT NOT NULL,
  birthday TEXT,
  due_date TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX children_album ON children(album_id);

-- A member is a person in one album. The row is created when they are invited:
-- account_id and joined_at stay empty until they join, and name stays empty if the
-- invite left it for them to choose.
CREATE TABLE members (
  id TEXT PRIMARY KEY,
  album_id TEXT NOT NULL REFERENCES albums(id),
  account_id TEXT REFERENCES accounts(id),
  name TEXT,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  can_upload INTEGER NOT NULL,
  can_comment INTEGER NOT NULL,
  invited_by TEXT REFERENCES members(id),
  device_name TEXT,
  created_at INTEGER NOT NULL,
  joined_at INTEGER
);
CREATE INDEX members_album ON members(album_id);
CREATE UNIQUE INDEX members_album_account ON members(album_id, account_id) WHERE account_id IS NOT NULL;

-- Who sees what, and who sees whom. Every album has one group with is_everyone = 1.
CREATE TABLE share_groups (
  id TEXT PRIMARY KEY,
  album_id TEXT NOT NULL REFERENCES albums(id),
  name TEXT NOT NULL,
  is_everyone INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX share_groups_album ON share_groups(album_id);

CREATE TABLE group_members (
  group_id TEXT NOT NULL REFERENCES share_groups(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  PRIMARY KEY (group_id, member_id)
);
CREATE INDEX group_members_member ON group_members(member_id);

-- Single-use links. 'owner' sets up or recovers the person who runs the server;
-- 'member' joins an album as member_id, or signs that member back in on a new device.
CREATE TABLE invites (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('owner', 'member')),
  member_id TEXT REFERENCES members(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX invites_member ON invites(member_id);

CREATE TABLE uploads (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  storage_key TEXT NOT NULL,
  storage_upload_id TEXT NOT NULL,
  content_type TEXT NOT NULL,
  total_size INTEGER NOT NULL,
  part_size INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE TABLE upload_parts (
  upload_id TEXT NOT NULL REFERENCES uploads(id),
  part_number INTEGER NOT NULL,
  etag TEXT NOT NULL,
  size INTEGER NOT NULL,
  PRIMARY KEY (upload_id, part_number)
);
