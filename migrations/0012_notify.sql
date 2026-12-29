-- Whether this person wants a notification when there are new photos in this album. Their own
-- choice, kept with the membership so it holds on every phone they are signed in on.
ALTER TABLE members ADD COLUMN notify_new INTEGER NOT NULL DEFAULT 1;
