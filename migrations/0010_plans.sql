-- A paid album. Free albums are limited by photos and by video; a paid one only by its size.
-- Null for an album that has never been paid for. When the date passes the album is free again:
-- adding video stops if it holds more than a free album may, and nothing is deleted.
ALTER TABLE albums ADD COLUMN paid_until INTEGER;
