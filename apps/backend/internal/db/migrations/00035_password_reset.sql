-- +goose Up
-- When an owner last reset this person's password. Refresh tokens from before
-- server-side sessions cannot be revoked one by one, so they stop being
-- accepted for the account from the first reset on (ticket 172).
ALTER TABLE users ADD COLUMN password_reset_at timestamptz;

-- +goose Down
ALTER TABLE users DROP COLUMN password_reset_at;
