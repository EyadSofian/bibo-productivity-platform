package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// maxRepliesPerHour stops a stuck or scripted client, not a person.
const maxRepliesPerHour = 20

// EmployeeProfile is what Odoo says about the caller, for their own bubble.
type EmployeeProfile struct {
	Name       string `json:"name"`
	Job        string `json:"job"`
	Department string `json:"department"`
	Manager    string `json:"manager"`
}

// OwnHR returns the caller's own record in Odoo and the attendance, time off and
// balances the AI service last read for them (apps/ai/bibo_ai/hr.py). Both are nil
// for someone Odoo does not know, or without the AI layer.
func (s *Store) OwnHR(ctx context.Context, userID, businessID string) (*EmployeeProfile, json.RawMessage, error) {
	var p EmployeeProfile
	var odooID int
	err := s.pool.QueryRow(ctx,
		`SELECT e.odoo_id, e.name, e.job, e.department, e.manager
		   FROM ai.employee_links l
		   JOIN ai.odoo_employees e ON e.business_id = l.business_id AND e.odoo_id = l.odoo_id AND e.active
		   JOIN memberships m ON m.business_id = l.business_id AND m.user_id = l.user_id AND m.status = 'active'
		  WHERE l.user_id = $1 AND l.business_id = $2`, userID, businessID).
		Scan(&odooID, &p.Name, &p.Job, &p.Department, &p.Manager)
	if errors.Is(err, pgx.ErrNoRows) || aiSchemaMissing(err) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	var data []byte
	err = s.pool.QueryRow(ctx,
		`SELECT data FROM ai.employee_hr WHERE business_id = $1 AND odoo_id = $2`, businessID, odooID).Scan(&data)
	if errors.Is(err, pgx.ErrNoRows) || aiSchemaMissing(err) {
		return &p, nil, nil
	}
	return &p, data, err
}

// EmployeeReply is a message from an employee to management. Name is set for the owner only.
type EmployeeReply struct {
	ID        string    `json:"id"`
	Body      string    `json:"body"`
	CreatedAt time.Time `json:"created_at"`
	Read      bool      `json:"read"`
	UserID    string    `json:"user_id,omitempty"`
	Name      string    `json:"name,omitempty"`
}

// AddReply stores a message from the caller to the owner of their business.
func (s *Store) AddReply(ctx context.Context, userID, businessID, body string) (string, error) {
	var id string
	err := s.pool.QueryRow(ctx,
		`INSERT INTO employee_replies (business_id, user_id, body)
		 SELECT $1, $2, $3
		  WHERE (SELECT count(*) FROM employee_replies
		          WHERE user_id = $2 AND created_at > now() - interval '1 hour') < $4
		 RETURNING id::text`, businessID, userID, body, maxRepliesPerHour).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrTooMany
	}
	return id, err
}

// OwnReplies lists what the caller wrote in the last week, newest first.
func (s *Store) OwnReplies(ctx context.Context, userID, businessID string) ([]EmployeeReply, error) {
	return s.replies(ctx,
		`SELECT id::text, body, created_at, read_at IS NOT NULL, '', ''
		   FROM employee_replies
		  WHERE user_id = $1 AND business_id = $2 AND created_at > now() - interval '7 days'
		  ORDER BY created_at DESC LIMIT 20`, userID, businessID)
}

// Replies lists what employees wrote to management: the unread first, then the newest.
func (s *Store) Replies(ctx context.Context, businessID string) ([]EmployeeReply, error) {
	return s.replies(ctx,
		`SELECT r.id::text, r.body, r.created_at, r.read_at IS NOT NULL, r.user_id::text,
		        coalesce(nullif(u.display_name, ''), u.email, u.username, '')
		   FROM employee_replies r JOIN users u ON u.id = r.user_id
		  WHERE r.business_id = $1
		  ORDER BY (r.read_at IS NULL) DESC, r.created_at DESC LIMIT 50`, businessID)
}

func (s *Store) replies(ctx context.Context, sql string, args ...any) ([]EmployeeReply, error) {
	rows, err := s.pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[EmployeeReply])
	if out == nil {
		out = []EmployeeReply{}
	}
	return out, err
}

// MarkReplyRead records that management read it, and returns who wrote it.
func (s *Store) MarkReplyRead(ctx context.Context, businessID, id string) (string, error) {
	var userID string
	err := s.pool.QueryRow(ctx,
		`UPDATE employee_replies SET read_at = coalesce(read_at, now())
		  WHERE id = $1 AND business_id = $2 RETURNING user_id::text`, id, businessID).Scan(&userID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrNotFound
	}
	return userID, err
}

// SetWidgetState records whether the bubble is on this device's screen.
func (s *Store) SetWidgetState(ctx context.Context, userID, deviceID, state string) error {
	_, err := s.pool.Exec(ctx,
		`UPDATE devices SET widget_state = $3, widget_state_at = now()
		  WHERE id = $1 AND user_id = $2 AND widget_state IS DISTINCT FROM $3`, deviceID, userID, state)
	return err
}
