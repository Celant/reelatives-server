-- Where to send a notification for a signed-in device. Signing out deletes the row and the token with it.
ALTER TABLE sessions ADD COLUMN push_token TEXT;

-- When each person was last told about each kind of thing, so thirty photos make one notification.
CREATE TABLE push_sent (
  member_id TEXT NOT NULL REFERENCES members(id),
  kind TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (member_id, kind)
);
