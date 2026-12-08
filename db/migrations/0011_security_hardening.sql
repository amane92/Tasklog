-- A file pasted into an internal note is internal too: guests neither list nor download it.
ALTER TABLE attachments ADD COLUMN is_internal INTEGER NOT NULL DEFAULT 0;

-- Whether the account's owner has shown they receive mail at its address (invite link, password reset link,
-- or sign-in through the identity provider). Self-registration does not; accounts that existed before default to 1.
ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 1;

-- Who last changed a recurring rule. The issues the rule creates are attributed to them, not to whoever first made it.
ALTER TABLE recurring_issues ADD COLUMN updated_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL;
