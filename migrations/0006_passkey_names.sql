-- A person can hold several passkeys, so each needs something to tell it apart in a list:
-- the device it was made on, and when it was last used to sign in.
ALTER TABLE passkeys ADD COLUMN name TEXT;
ALTER TABLE passkeys ADD COLUMN last_used_at INTEGER;
