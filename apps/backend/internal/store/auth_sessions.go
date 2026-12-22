package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// Errors for session and login-policy decisions.
var (
	ErrSessionInvalid    = errors.New("session invalid")
	ErrRefreshReuse      = errors.New("refresh token reuse detected")
	ErrLocalAuthDisabled = errors.New("local authentication disabled for this organization")
	ErrAccountInactive   = errors.New("account is not active")
	ErrJoinCodeDisabled  = errors.New("join-code enrollment disabled")
)

// refreshReuseGrace tolerates two processes of the same agent (tray and an
// overlapping upgrade, or the supervisor restart path) presenting the token
// that was rotated away a moment ago. Inside the window the request is served
// with a fresh pair; outside it the presentation is treated as theft.
const refreshReuseGrace = 60 * time.Second

// AuthSession is a server-side refresh session.
type AuthSession struct {
	ID         string     `json:"id"`
	UserID     string     `json:"user_id"`
	BusinessID *string    `json:"business_id"`
	DeviceID   *string    `json:"device_id"`
	AuthMethod string     `json:"auth_method"`
	OSUser     string     `json:"os_user"`
	IP         string     `json:"ip"`
	UserAgent  string     `json:"user_agent"`
	CreatedAt  time.Time  `json:"created_at"`
	LastUsedAt time.Time  `json:"last_used_at"`
	ExpiresAt  time.Time  `json:"expires_at"`
	RevokedAt  *time.Time `json:"revoked_at"`
	RevokedWhy *string    `json:"revoked_reason"`
	RefreshJTI string     `json:"-"`
}

// NewSessionInput describes a session to create at sign-in.
type NewSessionInput struct {
	UserID     string
	BusinessID *string
	DeviceID   *string
	AuthMethod string // local | ldap | legacy
	OSUser     string
	IP         string
	UserAgent  string
	TTL        time.Duration
}

// CreateAuthSession inserts a session and returns its id and first refresh jti.
func (s *Store) CreateAuthSession(ctx context.Context, in NewSessionInput) (sessionID, jti string, err error) {
	jti = uuid.NewString()
	if in.TTL <= 0 {
		in.TTL = 30 * 24 * time.Hour
	}
	err = s.pool.QueryRow(ctx, `
		INSERT INTO authentication_sessions
		    (user_id, business_id, device_id, auth_method, refresh_jti, os_user, ip, user_agent, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => $9))
		RETURNING id`,
		in.UserID, in.BusinessID, in.DeviceID, in.AuthMethod, jti, truncate(in.OSUser, 256),
		truncate(in.IP, 64), truncate(in.UserAgent, 256), in.TTL.Seconds()).Scan(&sessionID)
	return sessionID, jti, err
}

// RotateResult is returned by a successful rotation.
type RotateResult struct {
	UserID     string
	BusinessID *string
	NewJTI     string
	ExpiresAt  time.Time
}

// RotateAuthSession exchanges the presented refresh jti for a new one.
//
//   - presented == current → rotate.
//   - presented == previous, and either recent or the current one was never
//     confirmed as received → replay: return the current jti again.
//   - anything else on a live session → reuse: the session is revoked.
//
// A replay does not rotate, so a client whose responses keep getting lost can
// retry with the same token any number of times (ticket 171). It cannot hide
// theft: once either holder uses the new access token (ConfirmRefresh), the old
// refresh token is reuse again as soon as the grace window ends.
//
// The session must be unexpired, unrevoked, and (when bound to a business) its
// membership must still be active. Lifecycle is re-checked on every refresh, so
// a suspended employee is cut off within one access-token lifetime even when
// no access-token check is configured.
func (s *Store) RotateAuthSession(ctx context.Context, sessionID, presentedJTI string) (RotateResult, error) {
	if _, err := uuid.Parse(sessionID); err != nil {
		return RotateResult{}, ErrSessionInvalid
	}
	if _, err := uuid.Parse(presentedJTI); err != nil {
		return RotateResult{}, ErrSessionInvalid
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return RotateResult{}, err
	}
	defer tx.Rollback(ctx)

	var (
		r         RotateResult
		current   string
		previous  *string
		rotatedAt *time.Time
		revoked   bool
		expired   bool
		memberOK  bool
		confirmed bool
	)
	err = tx.QueryRow(ctx, `
		SELECT s.user_id, s.business_id, s.refresh_jti::text, s.previous_refresh_jti::text, s.rotated_at,
		       s.revoked_at IS NOT NULL, s.expires_at <= now(),
		       (s.business_id IS NULL OR EXISTS (
		           SELECT 1 FROM memberships m
		            WHERE m.user_id = s.user_id AND m.business_id = s.business_id AND m.status = 'active')),
		       s.confirmed_refresh_jti IS NOT DISTINCT FROM s.refresh_jti, s.expires_at
		  FROM authentication_sessions s
		 WHERE s.id = $1
		   FOR UPDATE`, sessionID).Scan(&r.UserID, &r.BusinessID, &current, &previous, &rotatedAt,
		&revoked, &expired, &memberOK, &confirmed, &r.ExpiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return RotateResult{}, ErrSessionInvalid
	}
	if err != nil {
		return RotateResult{}, err
	}
	if revoked || expired {
		return RotateResult{}, ErrSessionInvalid
	}
	if !memberOK {
		if _, err := tx.Exec(ctx, `UPDATE authentication_sessions SET revoked_at = now(), revoked_reason = 'account_inactive' WHERE id = $1`, sessionID); err != nil {
			return RotateResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return RotateResult{}, err
		}
		return RotateResult{}, ErrAccountInactive
	}
	if presentedJTI != current && previous != nil && *previous == presentedJTI &&
		(!confirmed || (rotatedAt != nil && time.Since(*rotatedAt) < refreshReuseGrace)) {
		r.NewJTI = current
		return r, tx.Commit(ctx)
	}
	if presentedJTI != current {
		if _, err := tx.Exec(ctx, `UPDATE authentication_sessions SET revoked_at = now(), revoked_reason = 'refresh_reuse' WHERE id = $1`, sessionID); err != nil {
			return RotateResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return RotateResult{}, err
		}
		return RotateResult{}, ErrRefreshReuse
	}
	r.NewJTI = uuid.NewString()
	err = tx.QueryRow(ctx, `
		UPDATE authentication_sessions
		   SET previous_refresh_jti = refresh_jti, refresh_jti = $2, rotated_at = now(), last_used_at = now()
		 WHERE id = $1
		RETURNING expires_at`, sessionID, r.NewJTI).Scan(&r.ExpiresAt)
	if err != nil {
		return RotateResult{}, err
	}
	return r, tx.Commit(ctx)
}

// ConfirmRefresh implements auth.RefreshConfirmer: it records that the client
// holds the pair issued with refreshJTI. A superseded jti matches no row.
func (s *Store) ConfirmRefresh(ctx context.Context, sessionID, refreshJTI string) error {
	if _, err := uuid.Parse(sessionID); err != nil {
		return ErrSessionInvalid
	}
	if _, err := uuid.Parse(refreshJTI); err != nil {
		return ErrSessionInvalid
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE authentication_sessions SET confirmed_refresh_jti = $2
		 WHERE id = $1 AND refresh_jti = $2 AND confirmed_refresh_jti IS DISTINCT FROM $2`,
		sessionID, refreshJTI)
	return err
}

// SessionActive implements auth.SessionChecker.
func (s *Store) SessionActive(ctx context.Context, sessionID string) (bool, error) {
	if _, err := uuid.Parse(sessionID); err != nil {
		return false, nil
	}
	var ok bool
	err := s.pool.QueryRow(ctx, `
		SELECT s.revoked_at IS NULL AND s.expires_at > now()
		       AND (s.business_id IS NULL OR EXISTS (
		           SELECT 1 FROM memberships m
		            WHERE m.user_id = s.user_id AND m.business_id = s.business_id AND m.status = 'active'))
		  FROM authentication_sessions s WHERE s.id = $1`, sessionID).Scan(&ok)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return ok, err
}

// RevokeAuthSession revokes one session if it belongs to userID (self-logout).
func (s *Store) RevokeOwnSession(ctx context.Context, userID, sessionID string) error {
	if _, err := uuid.Parse(sessionID); err != nil {
		return ErrNotFound
	}
	tag, err := s.pool.Exec(ctx, `
		UPDATE authentication_sessions SET revoked_at = now(), revoked_reason = 'logout'
		 WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`, sessionID, userID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// RevokeBusinessSession revokes a session bound to a business the owner owns.
func (s *Store) RevokeBusinessSession(ctx context.Context, ownerID, businessID, sessionID string) error {
	if _, err := uuid.Parse(sessionID); err != nil {
		return ErrNotFound
	}
	tag, err := s.pool.Exec(ctx, `
		UPDATE authentication_sessions s SET revoked_at = now(), revoked_reason = 'admin_revoked'
		  FROM businesses b
		 WHERE s.id = $1 AND s.revoked_at IS NULL
		   AND b.id = $2 AND b.owner_user_id = $3
		   AND (s.business_id = b.id OR (s.business_id IS NULL AND EXISTS (
		        SELECT 1 FROM memberships m WHERE m.user_id = s.user_id AND m.business_id = b.id AND m.role = 'employee')))`,
		sessionID, businessID, ownerID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// revokeUserSessionsTx revokes every live session a user holds in a business
// (and their unbound legacy sessions, which can reach that business too).
func revokeUserSessionsTx(ctx context.Context, q querier, businessID string, userIDs []string, reason string) (int64, error) {
	if len(userIDs) == 0 {
		return 0, nil
	}
	tag, err := q.Exec(ctx, `
		UPDATE authentication_sessions SET revoked_at = now(), revoked_reason = $3
		 WHERE user_id = ANY($2::uuid[]) AND revoked_at IS NULL
		   AND (business_id = $1 OR business_id IS NULL)`, businessID, userIDs, reason)
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}

// ListBusinessSessions lists live sessions in a business (owner-scoped).
func (s *Store) ListBusinessSessions(ctx context.Context, ownerID, businessID, userID string, limit int) ([]AuthSession, error) {
	if limit <= 0 || limit > 200 {
		limit = 100
	}
	rows, err := s.pool.Query(ctx, `
		SELECT s.id, s.user_id, s.business_id, s.device_id, s.auth_method, s.os_user, s.ip, s.user_agent,
		       s.created_at, s.last_used_at, s.expires_at, s.revoked_at, s.revoked_reason
		  FROM authentication_sessions s
		  JOIN businesses b ON b.id = $1 AND b.owner_user_id = $2
		 WHERE s.business_id = b.id
		   AND ($3 = '' OR s.user_id::text = $3)
		   AND s.revoked_at IS NULL AND s.expires_at > now()
		 ORDER BY s.last_used_at DESC
		 LIMIT $4`, businessID, ownerID, userID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AuthSession{}
	for rows.Next() {
		var a AuthSession
		if err := rows.Scan(&a.ID, &a.UserID, &a.BusinessID, &a.DeviceID, &a.AuthMethod, &a.OSUser, &a.IP,
			&a.UserAgent, &a.CreatedAt, &a.LastUsedAt, &a.ExpiresAt, &a.RevokedAt, &a.RevokedWhy); err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// LocalLoginPolicy decides whether a password-verified local user may sign in,
// optionally into a specific business. It returns the business to bind the
// session to (nil when unbound).
//
// Owners always pass: the owner's local credential is the explicitly
// authorized break-glass path that keeps an organization recoverable when its
// directory is unreachable or misconfigured.
func (s *Store) LocalLoginPolicy(ctx context.Context, userID string, businessID *string) (*string, error) {
	if businessID != nil {
		var role, status, mode string
		err := s.pool.QueryRow(ctx, `
			SELECT m.role, m.status, COALESCE(a.auth_mode, 'local')
			  FROM memberships m
			  LEFT JOIN organization_auth_settings a ON a.business_id = m.business_id
			 WHERE m.user_id = $1 AND m.business_id = $2`, userID, *businessID).Scan(&role, &status, &mode)
		if errors.Is(err, pgx.ErrNoRows) || invalidUUID(err) {
			return nil, ErrForbidden
		}
		if err != nil {
			return nil, err
		}
		if role == "owner" {
			return businessID, nil
		}
		if status != "active" {
			return nil, ErrAccountInactive
		}
		if mode == "ldap" {
			return nil, ErrLocalAuthDisabled
		}
		return businessID, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT m.role, m.status, COALESCE(a.auth_mode, 'local')
		  FROM memberships m
		  LEFT JOIN organization_auth_settings a ON a.business_id = m.business_id
		 WHERE m.user_id = $1`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	total, usable, inactive := 0, 0, 0
	for rows.Next() {
		var role, status, mode string
		if err := rows.Scan(&role, &status, &mode); err != nil {
			return nil, err
		}
		total++
		switch {
		case role == "owner":
			return nil, nil
		case status != "active":
			inactive++
		case mode != "ldap":
			usable++
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	switch {
	case total == 0 || usable > 0:
		return nil, nil
	case inactive == total:
		return nil, ErrAccountInactive
	default:
		return nil, ErrLocalAuthDisabled
	}
}

// LegacyRefreshAllowed decides whether a pre-session refresh token may be
// upgraded. Directory users never held one; anyone with only inactive
// memberships is refused, and so is anyone whose password was reset since.
func (s *Store) LegacyRefreshAllowed(ctx context.Context, userID string) error {
	var source string
	var total, active int
	var reset bool
	err := s.pool.QueryRow(ctx, `
		SELECT u.auth_source,
		       (SELECT count(*) FROM memberships m WHERE m.user_id = u.id),
		       (SELECT count(*) FROM memberships m WHERE m.user_id = u.id AND m.status = 'active'),
		       u.password_reset_at IS NOT NULL
		  FROM users u WHERE u.id = $1`, userID).Scan(&source, &total, &active, &reset)
	if errors.Is(err, pgx.ErrNoRows) || invalidUUID(err) {
		return ErrSessionInvalid
	}
	if err != nil {
		return err
	}
	if source != "local" || reset {
		return ErrSessionInvalid
	}
	if total > 0 && active == 0 {
		return ErrAccountInactive
	}
	return nil
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}
