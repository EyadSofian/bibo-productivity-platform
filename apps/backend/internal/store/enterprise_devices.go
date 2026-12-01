package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// Enrollment errors. They are deliberately coarse toward the client: an
// expired, revoked, exhausted or unknown token all read as "invalid".
var (
	ErrEnrollmentInvalid = errors.New("enrollment token invalid")
	ErrDeviceRevoked     = errors.New("device revoked")
	ErrDeviceElsewhere   = errors.New("device is enrolled in another organization")
	ErrDeviceUnenrolled  = errors.New("device is not enrolled")
)

// EnrollmentToken is an issued (never re-displayed) enrollment credential.
type EnrollmentToken struct {
	ID          string     `json:"id"`
	BusinessID  string     `json:"business_id"`
	Label       string     `json:"label"`
	TokenPrefix string     `json:"token_prefix"`
	Channel     string     `json:"channel"`
	ExpiresAt   time.Time  `json:"expires_at"`
	MaxUses     int        `json:"max_uses"`
	UseCount    int        `json:"use_count"`
	CreatedAt   time.Time  `json:"created_at"`
	RevokedAt   *time.Time `json:"revoked_at"`
	Status      string     `json:"status"` // active | expired | exhausted | revoked
}

const tokenCols = `id, business_id, label, token_prefix, channel, expires_at, max_uses, use_count, created_at, revoked_at`

func scanToken(row pgx.Row) (EnrollmentToken, error) {
	var t EnrollmentToken
	err := row.Scan(&t.ID, &t.BusinessID, &t.Label, &t.TokenPrefix, &t.Channel, &t.ExpiresAt, &t.MaxUses,
		&t.UseCount, &t.CreatedAt, &t.RevokedAt)
	switch {
	case t.RevokedAt != nil:
		t.Status = "revoked"
	case !t.ExpiresAt.After(time.Now()):
		t.Status = "expired"
	case t.UseCount >= t.MaxUses:
		t.Status = "exhausted"
	default:
		t.Status = "active"
	}
	return t, err
}

// CreateEnrollmentToken stores a hashed token.
func (s *Store) CreateEnrollmentToken(ctx context.Context, actorID, businessID, label, channel string, ttl time.Duration, maxUses int, hash []byte, prefix string) (EnrollmentToken, error) {
	return scanToken(s.pool.QueryRow(ctx, `
		INSERT INTO enterprise_enrollment_tokens (business_id, label, token_hash, token_prefix, channel, expires_at, max_uses, created_by)
		VALUES ($1,$2,$3,$4,$5, now() + make_interval(secs => $6), $7, $8) RETURNING `+tokenCols,
		businessID, label, hash, prefix, channel, ttl.Seconds(), maxUses, actorID))
}

// ListEnrollmentTokens lists tokens newest first.
func (s *Store) ListEnrollmentTokens(ctx context.Context, businessID string) ([]EnrollmentToken, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+tokenCols+` FROM enterprise_enrollment_tokens WHERE business_id = $1 ORDER BY created_at DESC LIMIT 200`, businessID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []EnrollmentToken{}
	for rows.Next() {
		t, err := scanToken(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// GetEnrollmentToken returns one token (owner views / deployment config).
func (s *Store) GetEnrollmentToken(ctx context.Context, businessID, id string) (EnrollmentToken, error) {
	t, err := scanToken(s.pool.QueryRow(ctx, `SELECT `+tokenCols+` FROM enterprise_enrollment_tokens WHERE id = $1 AND business_id = $2`, id, businessID))
	if errors.Is(err, pgx.ErrNoRows) || invalidUUID(err) {
		return EnrollmentToken{}, ErrNotFound
	}
	return t, err
}

// RevokeEnrollmentToken revokes a token.
func (s *Store) RevokeEnrollmentToken(ctx context.Context, businessID, id string) error {
	tag, err := s.pool.Exec(ctx, `UPDATE enterprise_enrollment_tokens SET revoked_at = now() WHERE id = $1 AND business_id = $2 AND revoked_at IS NULL`, id, businessID)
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

// EnrollInput is a device's enrollment request.
type EnrollInput struct {
	TokenHash    []byte
	DeviceID     string
	Hostname     string
	OS           string
	AgentVersion string
	SecretHash   []byte
}

// EnrollResult describes the enrollment.
type EnrollResult struct {
	EnrollmentID string
	BusinessID   string
	TokenID      string
	Channel      string
	ReEnrolled   bool
}

// EnrollDevice consumes one use of a token and registers the device, in one
// transaction. The conditional UPDATE on use_count is the replay guard: two
// concurrent requests with a single-use token cannot both succeed.
func (s *Store) EnrollDevice(ctx context.Context, in EnrollInput) (EnrollResult, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return EnrollResult{}, err
	}
	defer tx.Rollback(ctx)
	var r EnrollResult
	err = tx.QueryRow(ctx, `
		UPDATE enterprise_enrollment_tokens SET use_count = use_count + 1
		 WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now() AND use_count < max_uses
		RETURNING id, business_id, channel`, in.TokenHash).Scan(&r.TokenID, &r.BusinessID, &r.Channel)
	if errors.Is(err, pgx.ErrNoRows) {
		return EnrollResult{}, ErrEnrollmentInvalid
	}
	if err != nil {
		return EnrollResult{}, err
	}
	var existingID, existingBiz string
	err = tx.QueryRow(ctx, `SELECT id, business_id FROM managed_device_enrollments WHERE device_id = $1 AND status = 'active' FOR UPDATE`,
		in.DeviceID).Scan(&existingID, &existingBiz)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		err = tx.QueryRow(ctx, `
			INSERT INTO managed_device_enrollments (business_id, device_id, hostname, os, agent_version, secret_hash, enrollment_token_id, last_seen_at)
			VALUES ($1,$2,$3,$4,$5,$6,$7, now()) RETURNING id`,
			r.BusinessID, in.DeviceID, truncate(in.Hostname, 255), truncate(in.OS, 128), truncate(in.AgentVersion, 64),
			in.SecretHash, r.TokenID).Scan(&r.EnrollmentID)
		if err != nil {
			return EnrollResult{}, err
		}
	case err != nil:
		return EnrollResult{}, err
	case existingBiz != r.BusinessID:
		// A device moves between organizations only after the current
		// organization revokes it; a token from another tenant cannot steal it.
		return EnrollResult{}, ErrDeviceElsewhere
	default:
		// Re-enrollment (reimage, lost secret): rotate the secret and revoke
		// sessions bound to the old one.
		if _, err := tx.Exec(ctx, `
			UPDATE managed_device_enrollments SET secret_hash = $2, hostname = $3, os = $4, agent_version = $5,
			       enrollment_token_id = $6, enrolled_at = now(), last_seen_at = now()
			 WHERE id = $1`, existingID, in.SecretHash, truncate(in.Hostname, 255), truncate(in.OS, 128),
			truncate(in.AgentVersion, 64), r.TokenID); err != nil {
			return EnrollResult{}, err
		}
		if _, err := tx.Exec(ctx, `UPDATE authentication_sessions SET revoked_at = now(), revoked_reason = 'device_reenrolled'
			WHERE device_id = $1 AND business_id = $2 AND revoked_at IS NULL`, in.DeviceID, r.BusinessID); err != nil {
			return EnrollResult{}, err
		}
		r.EnrollmentID, r.ReEnrolled = existingID, true
	}
	return r, tx.Commit(ctx)
}

// VerifyDevice checks a device credential for an organization and records a
// heartbeat. A revoked device yields ErrDeviceRevoked so the agent can say so.
func (s *Store) VerifyDevice(ctx context.Context, businessID, deviceID string, secretHash []byte) (string, error) {
	var id string
	var stored []byte
	var status string
	err := s.pool.QueryRow(ctx, `
		SELECT id, secret_hash, status FROM managed_device_enrollments
		 WHERE device_id = $1 AND business_id = $2
		 ORDER BY (status = 'active') DESC, enrolled_at DESC LIMIT 1`, deviceID, businessID).Scan(&id, &stored, &status)
	if errors.Is(err, pgx.ErrNoRows) || invalidUUID(err) {
		return "", ErrDeviceUnenrolled
	}
	if err != nil {
		return "", err
	}
	if !constantTimeEqual(stored, secretHash) {
		return "", ErrDeviceUnenrolled
	}
	if status != "active" {
		return "", ErrDeviceRevoked
	}
	_, err = s.pool.Exec(ctx, `UPDATE managed_device_enrollments SET last_seen_at = now() WHERE id = $1`, id)
	return id, err
}

// DeviceStatusByCredential returns the enrollment status for an agent that
// presents its credential (used to detect revocation without a user session).
func (s *Store) DeviceStatusByCredential(ctx context.Context, deviceID string, secretHash []byte) (businessID, status string, err error) {
	var stored []byte
	err = s.pool.QueryRow(ctx, `
		SELECT business_id, secret_hash, status FROM managed_device_enrollments
		 WHERE device_id = $1 ORDER BY (status = 'active') DESC, enrolled_at DESC LIMIT 1`, deviceID).Scan(&businessID, &stored, &status)
	if errors.Is(err, pgx.ErrNoRows) || invalidUUID(err) {
		return "", "", ErrDeviceUnenrolled
	}
	if err != nil {
		return "", "", err
	}
	if !constantTimeEqual(stored, secretHash) {
		return "", "", ErrDeviceUnenrolled
	}
	if status == "active" {
		_, _ = s.pool.Exec(ctx, `UPDATE managed_device_enrollments SET last_seen_at = now() WHERE device_id = $1 AND status = 'active'`, deviceID)
	}
	return businessID, status, nil
}

// AttachDeviceUser records the employee currently verified on a device.
func (s *Store) AttachDeviceUser(ctx context.Context, enrollmentID, userID, osUser string) error {
	_, err := s.pool.Exec(ctx, `UPDATE managed_device_enrollments SET current_user_id = $2, current_os_user = $3, last_seen_at = now() WHERE id = $1`,
		enrollmentID, userID, truncate(osUser, 256))
	return err
}

// ManagedDevice is a row of the Managed Devices page.
type ManagedDevice struct {
	ID              string     `json:"id"`
	DeviceID        string     `json:"device_id"`
	Hostname        string     `json:"hostname"`
	OS              string     `json:"os"`
	AgentVersion    string     `json:"agent_version"`
	Status          string     `json:"status"`
	EnrolledAt      time.Time  `json:"enrolled_at"`
	LastSeenAt      *time.Time `json:"last_seen_at"`
	CurrentUserID   *string    `json:"current_user_id"`
	CurrentUserName *string    `json:"current_user_name"`
	CurrentOSUser   string     `json:"current_os_user"`
	TokenLabel      *string    `json:"enrollment_token_label"`
	RevokedAt       *time.Time `json:"revoked_at"`
	RevokeReason    *string    `json:"revoke_reason"`
	// From the telemetry inventory, when the agent has synced.
	PresenceSeenAt *time.Time `json:"presence_seen_at"`
	TelemetryAgent *string    `json:"telemetry_agent_version"`
	ActiveSessions int        `json:"active_sessions"`
}

// ListManagedDevices returns the organization's enrolled devices and history.
func (s *Store) ListManagedDevices(ctx context.Context, businessID string) ([]ManagedDevice, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT e.id, e.device_id, e.hostname, e.os, e.agent_version, e.status, e.enrolled_at, e.last_seen_at,
		       e.current_user_id, u.display_name, e.current_os_user, t.label, e.revoked_at, e.revoke_reason,
		       d.presence_seen_at, d.agent_version,
		       (SELECT count(*) FROM authentication_sessions s WHERE s.device_id = e.device_id
		           AND s.business_id = e.business_id AND s.revoked_at IS NULL AND s.expires_at > now())::int
		  FROM managed_device_enrollments e
		  LEFT JOIN users u ON u.id = e.current_user_id
		  LEFT JOIN enterprise_enrollment_tokens t ON t.id = e.enrollment_token_id
		  LEFT JOIN LATERAL (SELECT presence_seen_at, agent_version FROM devices dv
		                      WHERE dv.id = e.device_id AND dv.business_id = e.business_id
		                      ORDER BY presence_seen_at DESC NULLS LAST LIMIT 1) d ON true
		 WHERE e.business_id = $1
		 ORDER BY e.status = 'active' DESC, e.last_seen_at DESC NULLS LAST
		 LIMIT 1000`, businessID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ManagedDevice{}
	for rows.Next() {
		var d ManagedDevice
		if err := rows.Scan(&d.ID, &d.DeviceID, &d.Hostname, &d.OS, &d.AgentVersion, &d.Status, &d.EnrolledAt,
			&d.LastSeenAt, &d.CurrentUserID, &d.CurrentUserName, &d.CurrentOSUser, &d.TokenLabel, &d.RevokedAt,
			&d.RevokeReason, &d.PresenceSeenAt, &d.TelemetryAgent, &d.ActiveSessions); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// RevokeManagedDevice revokes a device and every session bound to it.
func (s *Store) RevokeManagedDevice(ctx context.Context, actorID, businessID, enrollmentID, reason string) (string, int64, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", 0, err
	}
	defer tx.Rollback(ctx)
	var deviceID string
	err = tx.QueryRow(ctx, `
		UPDATE managed_device_enrollments SET status = 'revoked', revoked_at = now(), revoked_by = $3, revoke_reason = $4
		 WHERE id = $1 AND business_id = $2 AND status = 'active' RETURNING device_id`,
		enrollmentID, businessID, actorID, truncate(reason, 200)).Scan(&deviceID)
	if errors.Is(err, pgx.ErrNoRows) || invalidUUID(err) {
		return "", 0, ErrNotFound
	}
	if err != nil {
		return "", 0, err
	}
	tag, err := tx.Exec(ctx, `UPDATE authentication_sessions SET revoked_at = now(), revoked_reason = 'device_revoked'
		WHERE device_id = $1 AND business_id = $2 AND revoked_at IS NULL`, deviceID, businessID)
	if err != nil {
		return "", 0, err
	}
	return deviceID, tag.RowsAffected(), tx.Commit(ctx)
}

func constantTimeEqual(a, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	var v byte
	for i := range a {
		v |= a[i] ^ b[i]
	}
	return v == 0
}
