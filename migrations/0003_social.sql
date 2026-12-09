-- A comment on a photo or video. A reply points at the top-level comment it answers;
-- replies are one level deep. Deleting a comment deletes its replies.
CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  media_id TEXT NOT NULL REFERENCES media(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  parent_id TEXT REFERENCES comments(id),
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX comments_media ON comments(media_id, created_at);
CREATE INDEX comments_member ON comments(member_id);
CREATE INDEX comments_parent ON comments(parent_id);

-- One reaction per person per photo; choosing another replaces it.
CREATE TABLE reactions (
  media_id TEXT NOT NULL REFERENCES media(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (media_id, member_id)
);
CREATE INDEX reactions_member ON reactions(member_id);
