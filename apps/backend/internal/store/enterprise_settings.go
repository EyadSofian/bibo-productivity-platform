package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// querier is satisfied by both the pool and a transaction.
type querier interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// OwnsBusiness reports whether ownerID owns businessID. Invalid ids are false.
func (s *Store) OwnsBusiness(ctx context.Context, ownerID, businessID string) (bool, error) {
	owns, err := s.ownerOwnsBusiness(ctx, ownerID, businessID)
	if invalidUUID(err) {
		return false, nil
	}
	return owns, err
}

// AuthSettings is an organization's authentication configuration.
type AuthSettings struct {
	BusinessID           string    `json:"business_id"`
	AuthMode             string    `json:"auth_mode"`
	EnterpriseManaged    bool      `json:"enterprise_managed"`
	JoinCodeEnabled      bool      `json:"join_code_enabled"`
	PublicListingEnabled bool      `json:"public_listing_enabled"`
	EnrollmentPolicy     string    `json:"enrollment_policy"`
	DeactivationAction   string    `json:"deactivation_action"`
	SessionMaxAgeHours   int       `json:"session_max_age_hours"`
	OfflineGraceHours    int       `json:"offline_grace_hours"`
	// ManagedPasswordless lets an enrolled managed device start a session for
	// the directory user of its current OS login without a typed password.
	ManagedPasswordless bool      `json:"managed_passwordless"`
	UpdatedAt           time.Time `json:"updated_at"`
}

// DefaultAuthSettings is the behaviour of an organization with no row: the
// pre-enterprise standalone behaviour, unchanged.
func DefaultAuthSettings(businessID string) AuthSettings {
	return AuthSettings{BusinessID: businessID, AuthMode: "local", JoinCodeEnabled: true,
		PublicListingEnabled: true, EnrollmentPolicy: "optional", DeactivationAction: "suspend_and_revoke",
		SessionMaxAgeHours: 720, OfflineGraceHours: 72}
}

// GetAuthSettings returns the settings or the defaults when none are stored.
func (s *Store) GetAuthSettings(ctx context.Context, businessID string) (AuthSettings, error) {
	a := AuthSettings{BusinessID: businessID}
	err := s.pool.QueryRow(ctx, `
		SELECT auth_mode, enterprise_managed, join_code_enabled, public_listing_enabled, enrollment_policy,
		       deactivation_action, session_max_age_hours, offline_grace_hours, managed_passwordless, updated_at
		  FROM organization_auth_settings WHERE business_id = $1`, businessID).Scan(
		&a.AuthMode, &a.EnterpriseManaged, &a.JoinCodeEnabled, &a.PublicListingEnabled, &a.EnrollmentPolicy,
		&a.DeactivationAction, &a.SessionMaxAgeHours, &a.OfflineGraceHours, &a.ManagedPasswordless, &a.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) || invalidUUID(err) {
		return DefaultAuthSettings(businessID), nil
	}
	return a, err
}

// SaveAuthSettings upserts the settings.
func (s *Store) SaveAuthSettings(ctx context.Context, actorID string, a AuthSettings) (AuthSettings, error) {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO organization_auth_settings
		    (business_id, auth_mode, enterprise_managed, join_code_enabled, public_listing_enabled,
		     enrollment_policy, deactivation_action, session_max_age_hours, offline_grace_hours,
		     managed_passwordless, updated_at, updated_by)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now(), $11)
		ON CONFLICT (business_id) DO UPDATE SET
		    auth_mode = EXCLUDED.auth_mode, enterprise_managed = EXCLUDED.enterprise_managed,
		    join_code_enabled = EXCLUDED.join_code_enabled, public_listing_enabled = EXCLUDED.public_listing_enabled,
		    enrollment_policy = EXCLUDED.enrollment_policy, deactivation_action = EXCLUDED.deactivation_action,
		    session_max_age_hours = EXCLUDED.session_max_age_hours, offline_grace_hours = EXCLUDED.offline_grace_hours,
		    managed_passwordless = EXCLUDED.managed_passwordless,
		    updated_at = now(), updated_by = EXCLUDED.updated_by`,
		a.BusinessID, a.AuthMode, a.EnterpriseManaged, a.JoinCodeEnabled, a.PublicListingEnabled,
		a.EnrollmentPolicy, a.DeactivationAction, a.SessionMaxAgeHours, a.OfflineGraceHours,
		a.ManagedPasswordless, actorID)
	if err != nil {
		return AuthSettings{}, err
	}
	return s.GetAuthSettings(ctx, a.BusinessID)
}

// LDAPConnection is the stored directory configuration. BindPasswordEnc is the
// sealed secret and must never be serialized to a client.
type LDAPConnection struct {
	ID                  string     `json:"id"`
	BusinessID          string     `json:"business_id"`
	Connectivity        string     `json:"connectivity"`
	ConnectorID         *string    `json:"connector_id"`
	Host                string     `json:"host"`
	Port                int        `json:"port"`
	Security            string     `json:"security"`
	BaseDN              string     `json:"base_dn"`
	UserSearchBase      string     `json:"user_search_base"`
	GroupSearchBase     string     `json:"group_search_base"`
	BindDN              string     `json:"bind_dn"`
	BindPasswordEnc     []byte     `json:"-"`
	HasBindPassword     bool       `json:"has_bind_password"`
	UserFilter          string     `json:"user_filter"`
	UserListFilter      string     `json:"user_list_filter"`
	GroupFilter         string     `json:"group_filter"`
	UserDisabledFilter  string     `json:"user_disabled_filter"`
	AttrUsername        string     `json:"attr_username"`
	AttrEmail           string     `json:"attr_email"`
	AttrDisplayName     string     `json:"attr_display_name"`
	AttrEmployeeID      string     `json:"attr_employee_id"`
	AttrImmutableID     string     `json:"attr_immutable_id"`
	AttrMemberOf        string     `json:"attr_member_of"`
	AttrGroupMember     string     `json:"attr_group_member"`
	AttrGroupName       string     `json:"attr_group_name"`
	AttrDepartment      string     `json:"attr_department"`
	AttrManager         string     `json:"attr_manager"`
	CACertPEM           string     `json:"ca_cert_pem"`
	ConnectTimeoutS     int        `json:"connect_timeout_s"`
	SearchTimeoutS      int        `json:"search_timeout_s"`
	SyncIntervalMinutes int        `json:"sync_interval_minutes"`
	AllowedGroups       []string   `json:"allowed_groups"`
	AutoProvision       bool       `json:"auto_provision"`
	AutoDeactivate      bool       `json:"auto_deactivate"`
	Enabled             bool       `json:"enabled"`
	LastTestAt          *time.Time `json:"last_test_at"`
	LastTestOK          *bool      `json:"last_test_ok"`
	LastTestError       *string    `json:"last_test_error"`
	UpdatedAt           time.Time  `json:"updated_at"`
}

const ldapCols = `id, business_id, connectivity, connector_id, host, port, security, base_dn, user_search_base,
	group_search_base, bind_dn, bind_password_enc, user_filter, user_list_filter, group_filter, user_disabled_filter,
	attr_username, attr_email, attr_display_name, attr_employee_id, attr_immutable_id, attr_member_of,
	attr_group_member, attr_group_name, attr_department, attr_manager, ca_cert_pem, connect_timeout_s,
	search_timeout_s, sync_interval_minutes, allowed_groups, auto_provision, auto_deactivate, enabled,
	last_test_at, last_test_ok, last_test_error, updated_at`

func scanLDAP(row pgx.Row) (LDAPConnection, error) {
	var c LDAPConnection
	err := row.Scan(&c.ID, &c.BusinessID, &c.Connectivity, &c.ConnectorID, &c.Host, &c.Port, &c.Security,
		&c.BaseDN, &c.UserSearchBase, &c.GroupSearchBase, &c.BindDN, &c.BindPasswordEnc, &c.UserFilter,
		&c.UserListFilter, &c.GroupFilter, &c.UserDisabledFilter, &c.AttrUsername, &c.AttrEmail,
		&c.AttrDisplayName, &c.AttrEmployeeID, &c.AttrImmutableID, &c.AttrMemberOf, &c.AttrGroupMember,
		&c.AttrGroupName, &c.AttrDepartment, &c.AttrManager, &c.CACertPEM, &c.ConnectTimeoutS,
		&c.SearchTimeoutS, &c.SyncIntervalMinutes, &c.AllowedGroups, &c.AutoProvision, &c.AutoDeactivate,
		&c.Enabled, &c.LastTestAt, &c.LastTestOK, &c.LastTestError, &c.UpdatedAt)
	c.HasBindPassword = len(c.BindPasswordEnc) > 0
	return c, err
}

// GetLDAPConnection returns the organization's directory configuration.
func (s *Store) GetLDAPConnection(ctx context.Context, businessID string) (LDAPConnection, error) {
	c, err := scanLDAP(s.pool.QueryRow(ctx, `SELECT `+ldapCols+` FROM ldap_connections WHERE business_id = $1`, businessID))
	if errors.Is(err, pgx.ErrNoRows) || invalidUUID(err) {
		return LDAPConnection{}, ErrNotFound
	}
	return c, err
}

// SaveLDAPConnection upserts the configuration. newPasswordEnc nil keeps the
// stored secret; clearPassword removes it.
func (s *Store) SaveLDAPConnection(ctx context.Context, actorID string, c LDAPConnection, newPasswordEnc []byte, clearPassword bool) (LDAPConnection, error) {
	if c.AllowedGroups == nil {
		c.AllowedGroups = []string{}
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO ldap_connections (business_id, connectivity, connector_id, host, port, security, base_dn,
		    user_search_base, group_search_base, bind_dn, bind_password_enc, user_filter, user_list_filter,
		    group_filter, user_disabled_filter, attr_username, attr_email, attr_display_name, attr_employee_id,
		    attr_immutable_id, attr_member_of, attr_group_member, attr_group_name, attr_department, attr_manager,
		    ca_cert_pem, connect_timeout_s, search_timeout_s, sync_interval_minutes, allowed_groups,
		    auto_provision, auto_deactivate, enabled, updated_by)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,
		        $26,$27,$28,$29,$30,$31,$32,$33,$34)
		ON CONFLICT (business_id) DO UPDATE SET
		    connectivity=EXCLUDED.connectivity, connector_id=EXCLUDED.connector_id, host=EXCLUDED.host,
		    port=EXCLUDED.port, security=EXCLUDED.security, base_dn=EXCLUDED.base_dn,
		    user_search_base=EXCLUDED.user_search_base, group_search_base=EXCLUDED.group_search_base,
		    bind_dn=EXCLUDED.bind_dn,
		    bind_password_enc = CASE WHEN $35 THEN NULL
		                             WHEN EXCLUDED.bind_password_enc IS NOT NULL THEN EXCLUDED.bind_password_enc
		                             ELSE ldap_connections.bind_password_enc END,
		    user_filter=EXCLUDED.user_filter, user_list_filter=EXCLUDED.user_list_filter,
		    group_filter=EXCLUDED.group_filter, user_disabled_filter=EXCLUDED.user_disabled_filter,
		    attr_username=EXCLUDED.attr_username, attr_email=EXCLUDED.attr_email,
		    attr_display_name=EXCLUDED.attr_display_name, attr_employee_id=EXCLUDED.attr_employee_id,
		    attr_immutable_id=EXCLUDED.attr_immutable_id, attr_member_of=EXCLUDED.attr_member_of,
		    attr_group_member=EXCLUDED.attr_group_member, attr_group_name=EXCLUDED.attr_group_name,
		    attr_department=EXCLUDED.attr_department, attr_manager=EXCLUDED.attr_manager,
		    ca_cert_pem=EXCLUDED.ca_cert_pem, connect_timeout_s=EXCLUDED.connect_timeout_s,
		    search_timeout_s=EXCLUDED.search_timeout_s, sync_interval_minutes=EXCLUDED.sync_interval_minutes,
		    allowed_groups=EXCLUDED.allowed_groups, auto_provision=EXCLUDED.auto_provision,
		    auto_deactivate=EXCLUDED.auto_deactivate, enabled=EXCLUDED.enabled,
		    updated_at=now(), updated_by=EXCLUDED.updated_by`,
		c.BusinessID, c.Connectivity, c.ConnectorID, c.Host, c.Port, c.Security, c.BaseDN, c.UserSearchBase,
		c.GroupSearchBase, c.BindDN, newPasswordEnc, c.UserFilter, c.UserListFilter, c.GroupFilter,
		c.UserDisabledFilter, c.AttrUsername, c.AttrEmail, c.AttrDisplayName, c.AttrEmployeeID, c.AttrImmutableID,
		c.AttrMemberOf, c.AttrGroupMember, c.AttrGroupName, c.AttrDepartment, c.AttrManager, c.CACertPEM,
		c.ConnectTimeoutS, c.SearchTimeoutS, c.SyncIntervalMinutes, c.AllowedGroups, c.AutoProvision,
		c.AutoDeactivate, c.Enabled, actorID, clearPassword)
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23503" {
			return LDAPConnection{}, ErrNotFound // connector not in this tenant
		}
		return LDAPConnection{}, err
	}
	return s.GetLDAPConnection(ctx, c.BusinessID)
}

// RecordLDAPTest stores the latest diagnostic outcome.
func (s *Store) RecordLDAPTest(ctx context.Context, businessID string, ok bool, detail string) error {
	var errText any
	if !ok {
		errText = truncate(detail, 500)
	}
	_, err := s.pool.Exec(ctx, `UPDATE ldap_connections SET last_test_at = now(), last_test_ok = $2, last_test_error = $3 WHERE business_id = $1`,
		businessID, ok, errText)
	return err
}

// DueSync is an organization whose scheduled sync is due.
type DueSync struct{ BusinessID string }

// ListDueSyncs returns enabled connections whose interval elapsed since the
// last finished job (or that never ran).
func (s *Store) ListDueSyncs(ctx context.Context) ([]string, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT c.business_id
		  FROM ldap_connections c
		 WHERE c.enabled AND c.sync_interval_minutes > 0
		   AND NOT EXISTS (SELECT 1 FROM directory_sync_jobs j WHERE j.business_id = c.business_id AND j.status = 'running')
		   AND COALESCE((SELECT max(j.started_at) FROM directory_sync_jobs j WHERE j.business_id = c.business_id),
		                'epoch'::timestamptz) < now() - make_interval(mins => c.sync_interval_minutes)`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// Connector is an Enterprise Directory Connector registration.
type Connector struct {
	ID          string     `json:"id"`
	BusinessID  string     `json:"business_id"`
	Name        string     `json:"name"`
	TokenPrefix string     `json:"token_prefix"`
	Version     *string    `json:"version"`
	Hostname    *string    `json:"hostname"`
	LastSeenAt  *time.Time `json:"last_seen_at"`
	LastError   *string    `json:"last_error"`
	CreatedAt   time.Time  `json:"created_at"`
	RotatedAt   *time.Time `json:"rotated_at"`
	RevokedAt   *time.Time `json:"revoked_at"`
}

const connectorCols = `id, business_id, name, token_prefix, version, hostname, last_seen_at, last_error, created_at, rotated_at, revoked_at`

func scanConnector(row pgx.Row) (Connector, error) {
	var c Connector
	err := row.Scan(&c.ID, &c.BusinessID, &c.Name, &c.TokenPrefix, &c.Version, &c.Hostname, &c.LastSeenAt,
		&c.LastError, &c.CreatedAt, &c.RotatedAt, &c.RevokedAt)
	return c, err
}

// CreateConnector registers a connector with a hashed token.
func (s *Store) CreateConnector(ctx context.Context, actorID, businessID, name string, hash []byte, prefix string) (Connector, error) {
	return scanConnector(s.pool.QueryRow(ctx, `
		INSERT INTO directory_connectors (business_id, name, token_hash, token_prefix, created_by)
		VALUES ($1,$2,$3,$4,$5) RETURNING `+connectorCols, businessID, name, hash, prefix, actorID))
}

// ListConnectors lists an organization's connectors.
func (s *Store) ListConnectors(ctx context.Context, businessID string) ([]Connector, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+connectorCols+` FROM directory_connectors WHERE business_id = $1 ORDER BY created_at`, businessID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Connector{}
	for rows.Next() {
		c, err := scanConnector(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// RotateConnector replaces a live connector's token.
func (s *Store) RotateConnector(ctx context.Context, businessID, connectorID string, hash []byte, prefix string) (Connector, error) {
	c, err := scanConnector(s.pool.QueryRow(ctx, `
		UPDATE directory_connectors SET token_hash = $3, token_prefix = $4, rotated_at = now()
		 WHERE id = $2 AND business_id = $1 AND revoked_at IS NULL RETURNING `+connectorCols,
		businessID, connectorID, hash, prefix))
	if errors.Is(err, pgx.ErrNoRows) || invalidUUID(err) {
		return Connector{}, ErrNotFound
	}
	return c, err
}

// RevokeConnector permanently disables a connector.
func (s *Store) RevokeConnector(ctx context.Context, businessID, connectorID string) error {
	tag, err := s.pool.Exec(ctx, `UPDATE directory_connectors SET revoked_at = now() WHERE id = $2 AND business_id = $1 AND revoked_at IS NULL`,
		businessID, connectorID)
	if invalidUUID(err) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// ConnectorByTokenHash authenticates a connector.
func (s *Store) ConnectorByTokenHash(ctx context.Context, hash []byte) (Connector, error) {
	c, err := scanConnector(s.pool.QueryRow(ctx, `SELECT `+connectorCols+` FROM directory_connectors WHERE token_hash = $1 AND revoked_at IS NULL`, hash))
	if errors.Is(err, pgx.ErrNoRows) {
		return Connector{}, ErrNotFound
	}
	return c, err
}

// TouchConnector records a heartbeat.
func (s *Store) TouchConnector(ctx context.Context, connectorID, version, hostname, lastErr string) error {
	_, err := s.pool.Exec(ctx, `
		UPDATE directory_connectors SET last_seen_at = now(), version = NULLIF($2,''), hostname = NULLIF($3,''),
		       last_error = NULLIF($4,'') WHERE id = $1`, connectorID, truncate(version, 64), truncate(hostname, 255), truncate(lastErr, 500))
	return err
}

// AuditEvent is one enterprise audit row.
type AuditEvent struct {
	ID         int64          `json:"id"`
	BusinessID string         `json:"business_id"`
	ActorType  string         `json:"actor_type"`
	ActorID    string         `json:"actor_id"`
	ActorName  string         `json:"actor_name"`
	Action     string         `json:"action"`
	TargetType string         `json:"target_type"`
	TargetID   string         `json:"target_id"`
	Outcome    string         `json:"outcome"`
	Reason     string         `json:"reason"`
	IP         string         `json:"ip"`
	RequestID  string         `json:"request_id"`
	Metadata   map[string]any `json:"metadata"`
	CreatedAt  time.Time      `json:"created_at"`
}

// InsertAudit appends an audit event. Metadata must not contain secrets; the
// callers only pass ids, codes and counts.
func (s *Store) InsertAudit(ctx context.Context, e AuditEvent) error {
	if e.Metadata == nil {
		e.Metadata = map[string]any{}
	}
	meta, err := json.Marshal(e.Metadata)
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx, `
		INSERT INTO enterprise_audit_events (business_id, actor_type, actor_id, action, target_type, target_id,
		    outcome, reason, ip, request_id, metadata)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
		e.BusinessID, e.ActorType, truncate(e.ActorID, 256), e.Action, e.TargetType, truncate(e.TargetID, 256),
		e.Outcome, truncate(e.Reason, 500), truncate(e.IP, 64), truncate(e.RequestID, 128), meta)
	return err
}

// AuditQuery filters the audit log.
type AuditQuery struct {
	Action   string
	Outcome  string
	Search   string
	BeforeID int64
	Limit    int
}

// ListAudit returns events newest first, keyset-paginated by id.
func (s *Store) ListAudit(ctx context.Context, businessID string, q AuditQuery) ([]AuditEvent, error) {
	if q.Limit <= 0 || q.Limit > 200 {
		q.Limit = 50
	}
	rows, err := s.pool.Query(ctx, `
		SELECT e.id, e.business_id, e.actor_type, e.actor_id, COALESCE(u.display_name, ''), e.action,
		       e.target_type, e.target_id, e.outcome, e.reason, e.ip, e.request_id, e.metadata, e.created_at
		  FROM enterprise_audit_events e
		  LEFT JOIN users u ON e.actor_type = 'user' AND u.id::text = e.actor_id
		 WHERE e.business_id = $1
		   AND ($2 = '' OR e.action = $2 OR e.action LIKE $2 || '.%')
		   AND ($3 = '' OR e.outcome = $3)
		   AND ($4 = '' OR e.target_id ILIKE '%' || $4 || '%' OR e.reason ILIKE '%' || $4 || '%'
		        OR e.actor_id ILIKE '%' || $4 || '%' OR e.metadata::text ILIKE '%' || $4 || '%')
		   AND ($5 = 0 OR e.id < $5)
		 ORDER BY e.id DESC
		 LIMIT $6`, businessID, q.Action, q.Outcome, q.Search, q.BeforeID, q.Limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AuditEvent{}
	for rows.Next() {
		var e AuditEvent
		var meta []byte
		if err := rows.Scan(&e.ID, &e.BusinessID, &e.ActorType, &e.ActorID, &e.ActorName, &e.Action,
			&e.TargetType, &e.TargetID, &e.Outcome, &e.Reason, &e.IP, &e.RequestID, &meta, &e.CreatedAt); err != nil {
			return nil, err
		}
		_ = json.Unmarshal(meta, &e.Metadata)
		out = append(out, e)
	}
	return out, rows.Err()
}

// EnterpriseOverview is the dashboard summary.
type EnterpriseOverview struct {
	AuthMode            string     `json:"auth_mode"`
	EnterpriseManaged   bool       `json:"enterprise_managed"`
	JoinCodeEnabled     bool       `json:"join_code_enabled"`
	LDAPConfigured      bool       `json:"ldap_configured"`
	LDAPEnabled         bool       `json:"ldap_enabled"`
	LDAPConnectivity    string     `json:"ldap_connectivity"`
	LDAPHost            string     `json:"ldap_host"`
	LastTestAt          *time.Time `json:"last_test_at"`
	LastTestOK          *bool      `json:"last_test_ok"`
	LastSyncAt          *time.Time `json:"last_sync_at"`
	LastSyncStatus      *string    `json:"last_sync_status"`
	DirectoryIdentities int        `json:"directory_identities"`
	LinkedIdentities    int        `json:"linked_identities"`
	PendingLinks        int        `json:"pending_links"`
	ActiveEmployees     int        `json:"active_employees"`
	InactiveEmployees   int        `json:"inactive_employees"`
	EnrolledDevices     int        `json:"enrolled_devices"`
	RevokedDevices      int        `json:"revoked_devices"`
	ActiveEnrollTokens  int        `json:"active_enrollment_tokens"`
	ConnectorsTotal     int        `json:"connectors_total"`
	ConnectorsOnline    int        `json:"connectors_online"`
	AuthFailures24h     int        `json:"auth_failures_24h"`
	AuthSuccesses24h    int        `json:"auth_successes_24h"`
}

// GetEnterpriseOverview aggregates the overview counters.
func (s *Store) GetEnterpriseOverview(ctx context.Context, businessID string) (EnterpriseOverview, error) {
	set, err := s.GetAuthSettings(ctx, businessID)
	if err != nil {
		return EnterpriseOverview{}, err
	}
	o := EnterpriseOverview{AuthMode: set.AuthMode, EnterpriseManaged: set.EnterpriseManaged, JoinCodeEnabled: set.JoinCodeEnabled}
	if c, err := s.GetLDAPConnection(ctx, businessID); err == nil {
		o.LDAPConfigured, o.LDAPEnabled, o.LDAPConnectivity, o.LDAPHost = true, c.Enabled, c.Connectivity, c.Host
		o.LastTestAt, o.LastTestOK = c.LastTestAt, c.LastTestOK
	} else if !errors.Is(err, ErrNotFound) {
		return EnterpriseOverview{}, err
	}
	err = s.pool.QueryRow(ctx, `
		SELECT
		  (SELECT max(finished_at) FROM directory_sync_jobs WHERE business_id = $1 AND status = 'succeeded'),
		  (SELECT status FROM directory_sync_jobs WHERE business_id = $1 ORDER BY started_at DESC LIMIT 1),
		  (SELECT count(*) FROM external_identities WHERE business_id = $1),
		  (SELECT count(*) FROM external_identities WHERE business_id = $1 AND link_state = 'linked'),
		  (SELECT count(*) FROM external_identities WHERE business_id = $1 AND link_state = 'link_pending'),
		  (SELECT count(*) FROM memberships WHERE business_id = $1 AND role = 'employee' AND status = 'active'),
		  (SELECT count(*) FROM memberships WHERE business_id = $1 AND role = 'employee' AND status <> 'active'),
		  (SELECT count(*) FROM managed_device_enrollments WHERE business_id = $1 AND status = 'active'),
		  (SELECT count(*) FROM managed_device_enrollments WHERE business_id = $1 AND status = 'revoked'),
		  (SELECT count(*) FROM enterprise_enrollment_tokens WHERE business_id = $1 AND revoked_at IS NULL
		       AND expires_at > now() AND use_count < max_uses),
		  (SELECT count(*) FROM directory_connectors WHERE business_id = $1 AND revoked_at IS NULL),
		  (SELECT count(*) FROM directory_connectors WHERE business_id = $1 AND revoked_at IS NULL
		       AND last_seen_at > now() - interval '90 seconds'),
		  (SELECT count(*) FROM enterprise_audit_events WHERE business_id = $1 AND action LIKE 'auth.%'
		       AND outcome <> 'success' AND created_at > now() - interval '24 hours'),
		  (SELECT count(*) FROM enterprise_audit_events WHERE business_id = $1 AND action LIKE 'auth.%'
		       AND outcome = 'success' AND created_at > now() - interval '24 hours')`, businessID).Scan(
		&o.LastSyncAt, &o.LastSyncStatus, &o.DirectoryIdentities, &o.LinkedIdentities, &o.PendingLinks,
		&o.ActiveEmployees, &o.InactiveEmployees, &o.EnrolledDevices, &o.RevokedDevices, &o.ActiveEnrollTokens,
		&o.ConnectorsTotal, &o.ConnectorsOnline, &o.AuthFailures24h, &o.AuthSuccesses24h)
	return o, err
}

// IsPubliclyListed reports whether a business appears in the picker.
func (s *Store) JoinCodeAllowed(ctx context.Context, businessID string) (bool, error) {
	set, err := s.GetAuthSettings(ctx, businessID)
	if err != nil {
		return false, err
	}
	return set.JoinCodeEnabled && set.AuthMode != "ldap", nil
}
