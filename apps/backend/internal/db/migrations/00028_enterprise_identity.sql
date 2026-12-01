-- +goose Up
-- Enterprise Managed Mode (docs/adr/0005-enterprise-managed-ldap.md).
--
-- Additive only: new tables, defaulted columns, and one relaxed CHECK. Existing
-- standalone organizations keep their behaviour because every new column
-- defaults to the old semantics and organization_auth_settings rows are created
-- lazily (absent row = auth_mode 'local', join codes enabled).

-- Directory-provisioned users have no local identifier and no usable password.
ALTER TABLE users ADD COLUMN auth_source text NOT NULL DEFAULT 'local'
    CHECK (auth_source IN ('local','ldap'));
ALTER TABLE users DROP CONSTRAINT users_identifier_chk;
ALTER TABLE users ADD CONSTRAINT users_identifier_chk
    CHECK (email IS NOT NULL OR username IS NOT NULL OR auth_source <> 'local');

-- Account lifecycle is per organization: one person can be active in one
-- business and suspended in another.
ALTER TABLE memberships ADD COLUMN status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('pending','active','suspended','directory_disabled','deprovisioned'));
ALTER TABLE memberships ADD COLUMN status_changed_at timestamptz;
ALTER TABLE memberships ADD COLUMN status_reason text;
CREATE INDEX idx_memberships_business_status ON memberships (business_id, status);

CREATE TABLE organization_auth_settings (
    business_id              uuid PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
    auth_mode                text NOT NULL DEFAULT 'local' CHECK (auth_mode IN ('local','ldap','mixed')),
    enterprise_managed       boolean NOT NULL DEFAULT false,
    join_code_enabled        boolean NOT NULL DEFAULT true,
    -- Hidden from the unauthenticated company picker.
    public_listing_enabled   boolean NOT NULL DEFAULT true,
    -- 'optional': any signed-in employee may sync from any device.
    -- 'required': LDAP sign-in must come from an enrolled, non-revoked device.
    enrollment_policy        text NOT NULL DEFAULT 'optional' CHECK (enrollment_policy IN ('optional','required')),
    -- What happens to sessions when a directory account becomes ineligible.
    deactivation_action      text NOT NULL DEFAULT 'suspend_and_revoke'
        CHECK (deactivation_action IN ('suspend_and_revoke','revoke_sessions_only')),
    session_max_age_hours    integer NOT NULL DEFAULT 720 CHECK (session_max_age_hours BETWEEN 1 AND 2160),
    -- How long a managed agent may keep collecting while it cannot reach the
    -- backend before it pauses employee-attributed collection.
    offline_grace_hours      integer NOT NULL DEFAULT 72 CHECK (offline_grace_hours BETWEEN 0 AND 720),
    updated_at               timestamptz NOT NULL DEFAULT now(),
    updated_by               uuid REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE directory_connectors (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id   uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    name          text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
    token_hash    bytea NOT NULL,
    token_prefix  text NOT NULL,
    version       text,
    hostname      text,
    last_seen_at  timestamptz,
    last_error    text,
    created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    rotated_at    timestamptz,
    revoked_at    timestamptz,
    UNIQUE (business_id, id)
);
CREATE UNIQUE INDEX uq_directory_connectors_token ON directory_connectors (token_hash);
CREATE INDEX idx_directory_connectors_business ON directory_connectors (business_id);

CREATE TABLE ldap_connections (
    id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id             uuid NOT NULL UNIQUE REFERENCES businesses(id) ON DELETE CASCADE,
    connectivity            text NOT NULL DEFAULT 'direct' CHECK (connectivity IN ('direct','connector')),
    connector_id            uuid,
    host                    text NOT NULL DEFAULT '',
    port                    integer NOT NULL DEFAULT 636 CHECK (port BETWEEN 1 AND 65535),
    security                text NOT NULL DEFAULT 'ldaps' CHECK (security IN ('ldaps','starttls')),
    base_dn                 text NOT NULL DEFAULT '',
    user_search_base        text NOT NULL DEFAULT '',
    group_search_base       text NOT NULL DEFAULT '',
    bind_dn                 text NOT NULL DEFAULT '',
    -- AES-256-GCM sealed (ENTERPRISE_SECRET_KEY). Never returned by the API.
    bind_password_enc       bytea,
    user_filter             text NOT NULL DEFAULT '(&(objectClass=inetOrgPerson)(uid={username}))',
    user_list_filter        text NOT NULL DEFAULT '(objectClass=inetOrgPerson)',
    group_filter            text NOT NULL DEFAULT '(objectClass=groupOfNames)',
    user_disabled_filter    text NOT NULL DEFAULT '',
    attr_username           text NOT NULL DEFAULT 'uid',
    attr_email              text NOT NULL DEFAULT 'mail',
    attr_display_name       text NOT NULL DEFAULT 'cn',
    attr_employee_id        text NOT NULL DEFAULT 'employeeNumber',
    attr_immutable_id       text NOT NULL DEFAULT 'entryUUID',
    attr_member_of          text NOT NULL DEFAULT 'memberOf',
    attr_group_member       text NOT NULL DEFAULT 'member',
    attr_group_name         text NOT NULL DEFAULT 'cn',
    attr_department         text NOT NULL DEFAULT 'departmentNumber',
    attr_manager            text NOT NULL DEFAULT 'manager',
    ca_cert_pem             text NOT NULL DEFAULT '',
    connect_timeout_s       integer NOT NULL DEFAULT 10 CHECK (connect_timeout_s BETWEEN 1 AND 60),
    search_timeout_s        integer NOT NULL DEFAULT 15 CHECK (search_timeout_s BETWEEN 1 AND 120),
    sync_interval_minutes   integer NOT NULL DEFAULT 0 CHECK (sync_interval_minutes = 0 OR sync_interval_minutes BETWEEN 15 AND 10080),
    allowed_groups          text[] NOT NULL DEFAULT '{}',
    auto_provision          boolean NOT NULL DEFAULT true,
    auto_deactivate         boolean NOT NULL DEFAULT true,
    enabled                 boolean NOT NULL DEFAULT false,
    last_test_at            timestamptz,
    last_test_ok            boolean,
    last_test_error         text,
    created_at              timestamptz NOT NULL DEFAULT now(),
    updated_at              timestamptz NOT NULL DEFAULT now(),
    updated_by              uuid REFERENCES users(id) ON DELETE SET NULL,
    -- The connector must belong to the same tenant as the connection.
    CONSTRAINT fk_ldap_connector_business FOREIGN KEY (business_id, connector_id)
        REFERENCES directory_connectors (business_id, id),
    CONSTRAINT ldap_connector_required CHECK (connectivity <> 'connector' OR connector_id IS NOT NULL)
);

CREATE TABLE external_identities (
    id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id      uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    provider         text NOT NULL CHECK (provider IN ('ldap')),
    external_id      text NOT NULL CHECK (char_length(external_id) BETWEEN 1 AND 512),
    user_id          uuid REFERENCES users(id) ON DELETE SET NULL,
    dn               text NOT NULL DEFAULT '',
    username         text NOT NULL DEFAULT '',
    email            text NOT NULL DEFAULT '',
    display_name     text NOT NULL DEFAULT '',
    employee_number  text NOT NULL DEFAULT '',
    department       text NOT NULL DEFAULT '',
    manager_dn       text NOT NULL DEFAULT '',
    groups           text[] NOT NULL DEFAULT '{}',
    -- present | disabled | missing | ineligible : what the directory says.
    directory_state  text NOT NULL DEFAULT 'present'
        CHECK (directory_state IN ('present','disabled','missing','ineligible')),
    -- linked | link_pending | unlinked : the association with an app account.
    link_state       text NOT NULL DEFAULT 'unlinked'
        CHECK (link_state IN ('linked','link_pending','unlinked')),
    link_candidate_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
    last_auth_at     timestamptz,
    last_synced_at   timestamptz,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    UNIQUE (business_id, provider, external_id),
    CONSTRAINT external_identity_linked_has_user CHECK (link_state <> 'linked' OR user_id IS NOT NULL)
);
CREATE UNIQUE INDEX uq_external_identities_user ON external_identities (business_id, provider, user_id)
    WHERE user_id IS NOT NULL;
CREATE INDEX idx_external_identities_username ON external_identities (business_id, lower(username));
CREATE INDEX idx_external_identities_user ON external_identities (user_id);

CREATE TABLE directory_groups (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id    uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    dn             text NOT NULL,
    name           text NOT NULL DEFAULT '',
    member_count   integer NOT NULL DEFAULT 0,
    last_synced_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_directory_groups_dn ON directory_groups (business_id, lower(dn));

CREATE TABLE directory_group_mappings (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id           uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    group_dn              text NOT NULL CHECK (char_length(group_dn) BETWEEN 1 AND 1024),
    -- Only the unprivileged role is mappable. A directory group can never
    -- grant ownership of a business: that is enforced here, not only in code.
    role                  text NOT NULL DEFAULT 'employee' CHECK (role = 'employee'),
    department_id         uuid,
    job_role_id           uuid,
    priority              integer NOT NULL DEFAULT 100,
    created_at            timestamptz NOT NULL DEFAULT now(),
    created_by            uuid REFERENCES users(id) ON DELETE SET NULL,
    CONSTRAINT fk_group_mapping_department FOREIGN KEY (business_id, department_id)
        REFERENCES departments (business_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_group_mapping_job_role FOREIGN KEY (business_id, job_role_id)
        REFERENCES job_roles (business_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_directory_group_mappings_dn ON directory_group_mappings (business_id, lower(group_dn));

CREATE TABLE directory_sync_jobs (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id   uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    trigger       text NOT NULL CHECK (trigger IN ('manual','scheduled')),
    status        text NOT NULL DEFAULT 'running'
        CHECK (status IN ('running','succeeded','failed','aborted')),
    requested_by  uuid REFERENCES users(id) ON DELETE SET NULL,
    started_at    timestamptz NOT NULL DEFAULT now(),
    finished_at   timestamptz,
    heartbeat_at  timestamptz NOT NULL DEFAULT now(),
    stats         jsonb NOT NULL DEFAULT '{}'::jsonb,
    checkpoint    jsonb NOT NULL DEFAULT '{}'::jsonb,
    error_code    text,
    error_message text
);
-- The concurrency lock: at most one running sync per organization.
CREATE UNIQUE INDEX uq_directory_sync_running ON directory_sync_jobs (business_id) WHERE status = 'running';
CREATE INDEX idx_directory_sync_jobs_business ON directory_sync_jobs (business_id, started_at DESC);

CREATE TABLE enterprise_enrollment_tokens (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    label        text NOT NULL DEFAULT '' CHECK (char_length(label) <= 120),
    token_hash   bytea NOT NULL,
    token_prefix text NOT NULL,
    channel      text NOT NULL DEFAULT 'stable' CHECK (channel IN ('stable','pilot')),
    expires_at   timestamptz NOT NULL,
    max_uses     integer NOT NULL CHECK (max_uses BETWEEN 1 AND 1000),
    use_count    integer NOT NULL DEFAULT 0 CHECK (use_count >= 0),
    created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    revoked_at   timestamptz,
    CONSTRAINT enrollment_token_uses CHECK (use_count <= max_uses)
);
CREATE UNIQUE INDEX uq_enrollment_tokens_hash ON enterprise_enrollment_tokens (token_hash);
CREATE INDEX idx_enrollment_tokens_business ON enterprise_enrollment_tokens (business_id, created_at DESC);

-- Physical device identity, independent of who uses the device.
CREATE TABLE managed_device_enrollments (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id        uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    device_id          uuid NOT NULL,
    hostname           text NOT NULL DEFAULT '',
    os                 text NOT NULL DEFAULT '',
    agent_version      text NOT NULL DEFAULT '',
    secret_hash        bytea NOT NULL,
    status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    enrollment_token_id uuid REFERENCES enterprise_enrollment_tokens(id) ON DELETE SET NULL,
    enrolled_at        timestamptz NOT NULL DEFAULT now(),
    last_seen_at       timestamptz,
    current_user_id    uuid REFERENCES users(id) ON DELETE SET NULL,
    current_os_user    text NOT NULL DEFAULT '',
    revoked_at         timestamptz,
    revoked_by         uuid REFERENCES users(id) ON DELETE SET NULL,
    revoke_reason      text
);
-- A device is enrolled in at most one organization at a time.
CREATE UNIQUE INDEX uq_managed_device_active ON managed_device_enrollments (device_id) WHERE status = 'active';
CREATE INDEX idx_managed_devices_business ON managed_device_enrollments (business_id, status);

-- Server-side refresh sessions: rotation, reuse detection, revocation.
CREATE TABLE authentication_sessions (
    id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id            uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    business_id        uuid REFERENCES businesses(id) ON DELETE CASCADE,
    device_id          uuid,
    auth_method        text NOT NULL CHECK (auth_method IN ('local','ldap','legacy')),
    refresh_jti        uuid NOT NULL,
    -- The token rotated away most recently, accepted once within a short grace
    -- window so two agent processes refreshing concurrently are not treated as
    -- token theft. Any older token is reuse and revokes the session.
    previous_refresh_jti uuid,
    rotated_at         timestamptz,
    os_user            text NOT NULL DEFAULT '',
    ip                 text NOT NULL DEFAULT '',
    user_agent         text NOT NULL DEFAULT '',
    created_at         timestamptz NOT NULL DEFAULT now(),
    last_used_at       timestamptz NOT NULL DEFAULT now(),
    expires_at         timestamptz NOT NULL,
    revoked_at         timestamptz,
    revoked_reason     text
);
CREATE INDEX idx_auth_sessions_user ON authentication_sessions (user_id) WHERE revoked_at IS NULL;
CREATE INDEX idx_auth_sessions_device ON authentication_sessions (device_id) WHERE revoked_at IS NULL;
CREATE INDEX idx_auth_sessions_business ON authentication_sessions (business_id, created_at DESC);

CREATE TABLE enterprise_audit_events (
    id            bigserial PRIMARY KEY,
    business_id   uuid NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
    -- Text, not an FK: the trail must outlive the actor.
    actor_type    text NOT NULL CHECK (actor_type IN ('user','system','connector','device','anonymous')),
    actor_id      text NOT NULL DEFAULT '',
    action        text NOT NULL,
    target_type   text NOT NULL DEFAULT '',
    target_id     text NOT NULL DEFAULT '',
    outcome       text NOT NULL CHECK (outcome IN ('success','failure','denied')),
    reason        text NOT NULL DEFAULT '',
    ip            text NOT NULL DEFAULT '',
    request_id    text NOT NULL DEFAULT '',
    -- Never a password, token, secret or bind credential.
    metadata      jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_enterprise_audit_business ON enterprise_audit_events (business_id, created_at DESC);
CREATE INDEX idx_enterprise_audit_action ON enterprise_audit_events (business_id, action, created_at DESC);

-- +goose Down
-- Refuse to silently strand directory-only users: restoring the old CHECK
-- would fail on them anyway, and deleting them would destroy history.
-- +goose StatementBegin
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM users WHERE auth_source <> 'local' AND email IS NULL AND username IS NULL) THEN
        RAISE EXCEPTION 'directory-provisioned users exist; export/convert them before rolling back 00028';
    END IF;
END $$;
-- +goose StatementEnd
DROP TABLE enterprise_audit_events;
DROP TABLE authentication_sessions;
DROP TABLE managed_device_enrollments;
DROP TABLE enterprise_enrollment_tokens;
DROP TABLE directory_sync_jobs;
DROP TABLE directory_group_mappings;
DROP TABLE directory_groups;
DROP TABLE external_identities;
DROP TABLE ldap_connections;
DROP TABLE directory_connectors;
DROP TABLE organization_auth_settings;
DROP INDEX idx_memberships_business_status;
ALTER TABLE memberships DROP COLUMN status_reason;
ALTER TABLE memberships DROP COLUMN status_changed_at;
ALTER TABLE memberships DROP COLUMN status;
ALTER TABLE users DROP CONSTRAINT users_identifier_chk;
ALTER TABLE users ADD CONSTRAINT users_identifier_chk CHECK (email IS NOT NULL OR username IS NOT NULL);
ALTER TABLE users DROP COLUMN auth_source;
