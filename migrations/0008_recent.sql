-- Who has opened a photo or video full screen, and when they first did. Kept only while the album
-- has "seen by" switched on; switching it off deletes what was recorded.
CREATE TABLE media_views (
  media_id TEXT NOT NULL REFERENCES media(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (media_id, member_id)
);
CREATE INDEX media_views_member ON media_views(member_id);

ALTER TABLE albums ADD COLUMN seen_by INTEGER NOT NULL DEFAULT 1;

-- When each person last opened Recent, so what has happened since can be marked as new.
ALTER TABLE members ADD COLUMN recent_seen_at INTEGER;
