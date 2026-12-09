-- Photos and videos on an album's timeline.
--
-- Each item is two finished uploads made by the phone: the file itself and a small thumbnail.
-- The server stores what it is told about them (size, length, when it was taken) and never opens
-- either file.

CREATE TABLE media (
  id TEXT PRIMARY KEY,
  album_id TEXT NOT NULL REFERENCES albums(id),
  -- Who added it. Null once that person has been removed from the album; their photos stay.
  member_id TEXT REFERENCES members(id),
  kind TEXT NOT NULL CHECK (kind IN ('photo', 'video')),
  file_upload_id TEXT NOT NULL UNIQUE REFERENCES uploads(id),
  thumb_upload_id TEXT NOT NULL UNIQUE REFERENCES uploads(id),
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  duration_ms INTEGER,
  caption TEXT NOT NULL DEFAULT '',
  -- Who it is shared with: the whole album, the groups in media_groups, or parents only.
  audience TEXT NOT NULL CHECK (audience IN ('everyone', 'groups', 'admins')),
  -- When it was taken, which is what the timeline sorts by. Milliseconds since 1970.
  taken_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  -- Set when someone deletes it. The files are purged a while later.
  deleted_at INTEGER
);

CREATE INDEX media_timeline ON media (album_id, taken_at DESC, id DESC);

CREATE TABLE media_groups (
  media_id TEXT NOT NULL REFERENCES media(id),
  group_id TEXT NOT NULL REFERENCES share_groups(id),
  PRIMARY KEY (media_id, group_id)
);
