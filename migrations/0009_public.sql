-- What a server needs before strangers can sign up: who made each album, agreed terms, reports,
-- hiding, a standing link for app store reviewers, and a record of sign-ups to limit them by.

-- The account that created the album. On an open server each account may create one.
ALTER TABLE albums ADD COLUMN created_by TEXT REFERENCES accounts(id);
UPDATE albums SET created_by = (SELECT account_id FROM members WHERE album_id = albums.id AND role = 'admin' ORDER BY created_at, rowid LIMIT 1);

ALTER TABLE accounts ADD COLUMN terms_at INTEGER;
-- Set when someone deletes their account. The row stays as a bare id because their finished
-- uploads still point at it; nothing else about them is kept.
ALTER TABLE accounts ADD COLUMN deleted_at INTEGER;

-- One row per sign-up, holding a hash of the network address for a day, to limit how many one address makes.
CREATE TABLE signups (
  address_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX signups_created ON signups(created_at);

-- A report of a photo goes to whoever runs the server. A report of a comment goes to the album's
-- parents, and to the server as well when it says the comment is illegal.
CREATE TABLE reports (
  id TEXT PRIMARY KEY,
  album_id TEXT NOT NULL REFERENCES albums(id),
  -- Null once the reporter has left.
  reporter_id TEXT REFERENCES members(id),
  kind TEXT NOT NULL CHECK (kind IN ('media', 'comment')),
  media_id TEXT NOT NULL,
  comment_id TEXT,
  -- What the comment said and who wrote it, kept so the report still means something if it is edited away.
  comment_body TEXT,
  comment_member_id TEXT,
  reason TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  for_parents INTEGER NOT NULL,
  for_server INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  parents_done_at INTEGER,
  server_done_at INTEGER
);
CREATE INDEX reports_album ON reports(album_id);

-- What one person has chosen not to see: a person, or a photo or comment they reported.
CREATE TABLE hidden (
  member_id TEXT NOT NULL REFERENCES members(id),
  kind TEXT NOT NULL CHECK (kind IN ('person', 'media', 'comment')),
  target_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (member_id, kind, target_id)
);

-- A standing link into one album for app store reviewers. Unlike an invite it does not expire and
-- can be used many times; each use joins as a new guest. Revoking deletes the row.
CREATE TABLE review_links (
  token_hash TEXT PRIMARY KEY,
  album_id TEXT NOT NULL REFERENCES albums(id),
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX review_links_album ON review_links(album_id);

-- 1 for someone who came in through a review link. Guests are removed after a while.
ALTER TABLE members ADD COLUMN guest INTEGER NOT NULL DEFAULT 0;
