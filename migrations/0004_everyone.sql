-- "Everyone" is who a photo is shared with, not a group people belong to, so the built-in
-- whole-family group goes. Groups now only decide who receives a photo. Who can see whom is
-- everyone, less the pairs a parent has chosen to keep apart.

UPDATE media SET audience = 'everyone'
 WHERE audience = 'groups'
   AND id IN (SELECT mg.media_id FROM media_groups mg JOIN share_groups g ON g.id = mg.group_id WHERE g.is_everyone = 1);
DELETE FROM media_groups WHERE media_id IN (SELECT id FROM media WHERE audience = 'everyone');
DELETE FROM group_members WHERE group_id IN (SELECT id FROM share_groups WHERE is_everyone = 1);
DELETE FROM share_groups WHERE is_everyone = 1;

-- One rule: nobody on side 0 can see anybody on side 1, nor the other way round.
CREATE TABLE keep_apart (
  id TEXT PRIMARY KEY,
  album_id TEXT NOT NULL REFERENCES albums(id),
  created_at INTEGER NOT NULL
);
CREATE TABLE keep_apart_sides (
  rule_id TEXT NOT NULL REFERENCES keep_apart(id),
  side INTEGER NOT NULL,
  member_id TEXT NOT NULL REFERENCES members(id),
  PRIMARY KEY (rule_id, member_id)
);
CREATE INDEX keep_apart_sides_member ON keep_apart_sides (member_id);
