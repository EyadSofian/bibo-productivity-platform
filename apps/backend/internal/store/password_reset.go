package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

var (
	// ErrDirectoryAccount: the password lives in the company directory.
	ErrDirectoryAccount = errors.New("account signs in through the company directory")
	// ErrSharedAccount: the account also reaches a business the caller does not own.
	ErrSharedAccount = errors.New("account belongs to another business too")
)

// ResetEmployeePassword replaces an employee's password and ends all of their
// sessions, recording who did it in the same transaction. It returns the ids of
// the revoked sessions.
//
// One account can belong to several businesses, and a new password opens all of
// them. So the caller must own every business the account is a member of, and an
// account that owns a business can never be reset by someone else.
func (s *Store) ResetEmployeePassword(ctx context.Context, ownerID, businessID, employeeID, passwordHash, ip, requestID string) ([]string, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var source, status, mode string
	var foreign bool
	err = tx.QueryRow(ctx, `
		SELECT u.auth_source, m.status, COALESCE(a.auth_mode, 'local'),
		       EXISTS (SELECT 1 FROM businesses o WHERE o.owner_user_id = u.id)
		       OR EXISTS (SELECT 1 FROM memberships om JOIN businesses ob ON ob.id = om.business_id
		                   WHERE om.user_id = u.id AND (om.role = 'owner' OR ob.owner_user_id <> $1))
		  FROM users u
		  JOIN memberships m ON m.user_id = u.id AND m.role = 'employee'
		  JOIN businesses b ON b.id = m.business_id AND b.owner_user_id = $1
		  LEFT JOIN organization_auth_settings a ON a.business_id = b.id
		 WHERE b.id = $2 AND u.id = $3
		   FOR UPDATE OF u`, ownerID, businessID, employeeID).Scan(&source, &status, &mode, &foreign)
	switch {
	case errors.Is(err, pgx.ErrNoRows) || invalidUUID(err):
		return nil, ErrNotFound
	case err != nil:
		return nil, err
	case foreign:
		return nil, ErrSharedAccount
	case source != "local" || mode == "ldap":
		return nil, ErrDirectoryAccount
	case status != "active":
		return nil, ErrAccountInactive
	}

	if _, err := tx.Exec(ctx, `UPDATE users SET password_hash = $2, password_reset_at = now() WHERE id = $1`,
		employeeID, passwordHash); err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx, `
		UPDATE authentication_sessions SET revoked_at = now(), revoked_reason = 'password_reset'
		 WHERE user_id = $1 AND revoked_at IS NULL RETURNING id::text`, employeeID)
	if err != nil {
		return nil, err
	}
	sessions, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO enterprise_audit_events (business_id, actor_type, actor_id, action, target_type, target_id,
		    outcome, ip, request_id, metadata)
		VALUES ($1, 'user', $2, 'employee.password_reset', 'user', $3, 'success', $4, $5,
		        jsonb_build_object('sessions_revoked', $6::int))`,
		businessID, ownerID, employeeID, truncate(ip, 64), truncate(requestID, 128), len(sessions)); err != nil {
		return nil, err
	}
	return sessions, tx.Commit(ctx)
}
