-- +goose Up
-- Managed passwordless sign-in (docs/adr/0005-enterprise-managed-ldap.md §6, Mode B).
--
-- Additive only. When true, an enrolled, non-revoked managed device may start a
-- session for the directory user named by the device's current OS login WITHOUT
-- a password: the server confirms, via the read-only service account, that the
-- directory user exists, is enabled and is group-eligible. Trust rests on the
-- per-device secret and IT-managed, domain-joined machines. Off by default, so
-- every existing organization keeps requiring a typed directory password.
ALTER TABLE organization_auth_settings
    ADD COLUMN managed_passwordless boolean NOT NULL DEFAULT false;

-- +goose Down
ALTER TABLE organization_auth_settings
    DROP COLUMN managed_passwordless;
