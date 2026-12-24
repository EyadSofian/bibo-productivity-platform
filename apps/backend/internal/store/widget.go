package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// WidgetSections are the parts of the desktop widget an owner can show or hide.
var WidgetSections = []string{"hours", "idle", "task", "tasks", "summary", "messages"}

// WidgetPolicy is what the owner decided for the desktop widget and its alerts.
type WidgetPolicy struct {
	Enabled          bool     `json:"enabled"`
	Sections         []string `json:"sections"`
	NotifyNewTasks   bool     `json:"notify_new_tasks"`
	IdleAlertMinutes int      `json:"idle_alert_minutes"`
}

// WidgetPolicyFor reads a business's widget policy.
func (s *Store) WidgetPolicyFor(ctx context.Context, businessID string) (WidgetPolicy, error) {
	var p WidgetPolicy
	err := s.pool.QueryRow(ctx,
		`SELECT widget_enabled, widget_sections, notify_new_tasks, idle_alert_minutes FROM businesses WHERE id = $1`,
		businessID).Scan(&p.Enabled, &p.Sections, &p.NotifyNewTasks, &p.IdleAlertMinutes)
	if errors.Is(err, pgx.ErrNoRows) {
		return p, ErrNotFound
	}
	return p, err
}

// EmployeeMessage is a message as its recipient sees it.
type EmployeeMessage struct {
	ID        string    `json:"id"`
	Body      string    `json:"body"`
	CreatedAt time.Time `json:"created_at"`
	Read      bool      `json:"read"`
}

// SentMessage is a message as the owner sees it.
type SentMessage struct {
	ID         string    `json:"id"`
	Body       string    `json:"body"`
	CreatedAt  time.Time `json:"created_at"`
	Recipients []string  `json:"recipients"`
	ReadCount  int       `json:"read_count"`
}

// SendMessage stores a message for the given employees, or for every active
// employee when userIDs is empty, and returns who received it. The caller must
// have checked that senderID owns the business. A user who is not an active
// employee of the business fails the whole send with ErrNotFound.
func (s *Store) SendMessage(ctx context.Context, senderID, businessID, body string, userIDs []string) (string, []string, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", nil, err
	}
	defer tx.Rollback(ctx)

	var id string
	if err := tx.QueryRow(ctx,
		`INSERT INTO employee_messages (business_id, sender_id, body) VALUES ($1, $2, $3) RETURNING id::text`,
		businessID, senderID, body).Scan(&id); err != nil {
		return "", nil, err
	}
	rows, err := tx.Query(ctx,
		`INSERT INTO employee_message_recipients (message_id, user_id)
		 SELECT $1::uuid, m.user_id FROM memberships m
		  WHERE m.business_id = $2 AND m.role = 'employee' AND m.status = 'active'
		    AND (cardinality($3::uuid[]) = 0 OR m.user_id = ANY($3::uuid[]))
		 RETURNING user_id::text`, id, businessID, append([]string{}, userIDs...))
	if err != nil {
		return "", nil, err
	}
	sent, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return "", nil, err
	}
	if len(sent) == 0 || (len(userIDs) > 0 && len(sent) != len(userIDs)) {
		return "", nil, ErrNotFound
	}
	return id, sent, tx.Commit(ctx)
}

// SentMessages lists a business's latest messages, newest first.
func (s *Store) SentMessages(ctx context.Context, businessID string, limit int) ([]SentMessage, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT m.id::text, m.body, m.created_at,
		        coalesce(array_agg(r.user_id::text) FILTER (WHERE r.user_id IS NOT NULL), '{}'),
		        count(r.read_at)::int
		   FROM employee_messages m
		   LEFT JOIN employee_message_recipients r ON r.message_id = m.id
		  WHERE m.business_id = $1
		  GROUP BY m.id ORDER BY m.created_at DESC LIMIT $2`, businessID, limit)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[SentMessage])
	if out == nil {
		out = []SentMessage{}
	}
	return out, err
}

// MessagesFor returns the person's unread messages and those of the last week,
// newest first. Messages of a business they left are not shown.
func (s *Store) MessagesFor(ctx context.Context, userID, businessID string) ([]EmployeeMessage, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT m.id::text, m.body, m.created_at, r.read_at IS NOT NULL
		   FROM employee_message_recipients r
		   JOIN employee_messages m ON m.id = r.message_id
		  WHERE r.user_id = $1 AND m.business_id = $2
		    AND (r.read_at IS NULL OR m.created_at > now() - interval '7 days')
		  ORDER BY (r.read_at IS NULL) DESC, m.created_at DESC LIMIT 20`, userID, businessID)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[EmployeeMessage])
	if out == nil {
		out = []EmployeeMessage{}
	}
	return out, err
}

// MarkMessageRead records the first time the recipient confirmed a message.
func (s *Store) MarkMessageRead(ctx context.Context, userID, messageID string) error {
	ct, err := s.pool.Exec(ctx,
		`UPDATE employee_message_recipients SET read_at = coalesce(read_at, now())
		  WHERE message_id = $1 AND user_id = $2`, messageID, userID)
	if err != nil {
		return err
	}
	if ct.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// DeviceIDsOf returns the live devices of a business, limited to userIDs when
// given. Used only to wake agents early.
func (s *Store) DeviceIDsOf(ctx context.Context, businessID string, userIDs []string) ([]string, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT id::text FROM devices
		  WHERE business_id = $1 AND deleted_at IS NULL
		    AND (cardinality($2::uuid[]) = 0 OR user_id = ANY($2::uuid[]))`,
		businessID, append([]string{}, userIDs...))
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// WorkEmails returns the addresses a member is known by at work, best first: the
// one Odoo has for them, then their BiBo login.
func (s *Store) WorkEmails(ctx context.Context, userID, businessID string) ([]string, error) {
	var login string
	err := s.pool.QueryRow(ctx,
		`SELECT coalesce(u.email, '') FROM users u
		   JOIN memberships m ON m.user_id = u.id AND m.business_id = $2 AND m.status = 'active'
		  WHERE u.id = $1`, userID, businessID).Scan(&login)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	var work string
	err = s.pool.QueryRow(ctx,
		`SELECT e.work_email FROM ai.employee_links l
		   JOIN ai.odoo_employees e ON e.business_id = l.business_id AND e.odoo_id = l.odoo_id AND e.active
		  WHERE l.user_id = $1 AND l.business_id = $2`, userID, businessID).Scan(&work)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) && !aiSchemaMissing(err) {
		return nil, err
	}
	out := []string{}
	for _, e := range []string{work, login} {
		e = strings.ToLower(strings.TrimSpace(e))
		if strings.Contains(e, "@") && (len(out) == 0 || out[0] != e) {
			out = append(out, e)
		}
	}
	return out, nil
}
