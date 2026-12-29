-- What has been paid for through an app store. A plan is a subscription a parent takes out; the
-- store renews it and `expires_at` follows the store. A gift is a year paid for once by anyone in
-- the album; it is added to albums.paid_until, and `expires_at` records where that then stood.
-- `store_ref` is what the store knows the purchase by, and one purchase can only ever count for
-- one album.
CREATE TABLE purchases (
  id TEXT PRIMARY KEY,
  album_id TEXT NOT NULL REFERENCES albums(id),
  member_id TEXT REFERENCES members(id),
  store TEXT NOT NULL,
  kind TEXT NOT NULL,
  product TEXT NOT NULL,
  store_ref TEXT NOT NULL,
  -- For a gift: whether the giver wanted the parents told who it was from.
  named INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  checked_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (store, store_ref)
);
CREATE INDEX purchases_album ON purchases(album_id);

-- Which notice about paid time running out the parents have had: 0 none, 1 a month before, 2 on the day.
ALTER TABLE albums ADD COLUMN paid_notice INTEGER NOT NULL DEFAULT 0;
