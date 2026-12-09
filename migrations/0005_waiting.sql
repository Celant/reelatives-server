-- What a relative adds waits for a parent to share it on or keep it for parents. Set when it is
-- added, cleared the first time a parent decides.
ALTER TABLE media ADD COLUMN waiting INTEGER NOT NULL DEFAULT 0;
UPDATE media SET waiting = 1
 WHERE audience = 'admins' AND deleted_at IS NULL
   AND member_id IN (SELECT id FROM members WHERE role = 'member');
