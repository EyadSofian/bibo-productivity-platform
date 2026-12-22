-- +goose Up
-- The refresh generation the client has proven it received, by using the access
-- token issued with it. While the current generation is unconfirmed the previous
-- refresh token stays valid: the rotation response may have been lost, and that
-- must not sign a working device out (ticket 171).
ALTER TABLE authentication_sessions ADD COLUMN confirmed_refresh_jti uuid;

-- +goose Down
ALTER TABLE authentication_sessions DROP COLUMN confirmed_refresh_jti;
