-- "Everyone" is who a photo is shared with, not a group people belong to. The built-in
-- whole-family group goes, and whether relatives can see each other becomes a setting of the album.

-- 'everyone': relatives see everybody in the album. 'groups': only people they share a group with.
ALTER TABLE albums ADD COLUMN people_visibility TEXT NOT NULL DEFAULT 'everyone';

UPDATE media SET audience = 'everyone'
 WHERE audience = 'groups'
   AND id IN (SELECT mg.media_id FROM media_groups mg JOIN share_groups g ON g.id = mg.group_id WHERE g.is_everyone = 1);
DELETE FROM media_groups WHERE media_id IN (SELECT id FROM media WHERE audience = 'everyone');
DELETE FROM group_members WHERE group_id IN (SELECT id FROM share_groups WHERE is_everyone = 1);
DELETE FROM share_groups WHERE is_everyone = 1;
