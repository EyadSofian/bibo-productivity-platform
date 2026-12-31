package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// WidgetSections are the parts of the desktop widget an owner can show or hide.
var WidgetSections = []string{"hours", "idle", "task", "tasks", "summary", "attendance", "messages"}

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
	// Action is what confirming means: nil = read, "ready" = ready to start.
	Action *string `json:"action"`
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
	return s.sendMessage(ctx, &senderID, businessID, body, userIDs, nil, nil)
}

// SendReadyCall asks these people to confirm they are ready. It has no human
// sender, and it leaves their widget after ttl whether they answered or not.
func (s *Store) SendReadyCall(ctx context.Context, businessID, body string, userIDs []string, ttl time.Duration) (string, []string, error) {
	if len(userIDs) == 0 {
		return "", nil, ErrNotFound // an empty list means everyone below
	}
	action, expires := "ready", time.Now().Add(ttl)
	return s.sendMessage(ctx, nil, businessID, body, userIDs, &action, &expires)
}

func (s *Store) sendMessage(ctx context.Context, senderID *string, businessID, body string, userIDs []string, action *string, expires *time.Time) (string, []string, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", nil, err
	}
	defer tx.Rollback(ctx)

	var id string
	if err := tx.QueryRow(ctx,
		`INSERT INTO employee_messages (business_id, sender_id, body, action, expires_at) VALUES ($1, $2, $3, $4, $5) RETURNING id::text`,
		businessID, senderID, body, action, expires).Scan(&id); err != nil {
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
		`SELECT m.id::text, m.body, m.created_at, r.read_at IS NOT NULL, m.action
		   FROM employee_message_recipients r
		   JOIN employee_messages m ON m.id = r.message_id
		  WHERE r.user_id = $1 AND m.business_id = $2
		    AND (r.read_at IS NULL OR m.created_at > now() - interval '7 days')
		    AND (m.expires_at IS NULL OR m.expires_at > now())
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

// OdooMember is an active employee found by their Odoo hr.employee id.
type OdooMember struct {
	OdooID int
	UserID string
	// Versions of the desktop app on their live devices.
	Versions []string
	// State is what the device last heard from is doing now: active, idle,
	// online (tracking paused) or offline. Since is when that began.
	State string
	Since *time.Time
}

// MembersByOdooID finds the active employees of a business behind these Odoo
// hr.employee ids. Someone without a linked BiBo account is simply missing.
func (s *Store) MembersByOdooID(ctx context.Context, businessID string, odooIDs []int) ([]OdooMember, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT l.odoo_id, l.user_id::text,
		        coalesce(array_agg(d.agent_version) FILTER (WHERE d.agent_version IS NOT NULL), '{}'),
		        coalesce((array_agg(d.presence_state ORDER BY d.presence_seen_at DESC)
		                  FILTER (WHERE d.presence_seen_at > now() - $3::interval))[1], 'offline'),
		        to_timestamp((array_agg(d.presence_since ORDER BY d.presence_seen_at DESC)
		                  FILTER (WHERE d.presence_seen_at > now() - $3::interval))[1])
		   FROM ai.employee_links l
		   JOIN memberships m ON m.user_id = l.user_id AND m.business_id = l.business_id
		    AND m.role = 'employee' AND m.status = 'active'
		   LEFT JOIN devices d ON d.user_id = l.user_id AND d.business_id = l.business_id AND d.deleted_at IS NULL
		  WHERE l.business_id = $1 AND l.odoo_id = ANY($2::int[])
		  GROUP BY l.odoo_id, l.user_id ORDER BY l.odoo_id`, businessID, odooIDs, PresenceOfflineAfter)
	if err == nil {
		var out []OdooMember
		if out, err = pgx.CollectRows(rows, pgx.RowToStructByPos[OdooMember]); err == nil {
			return out, nil
		}
	}
	if aiSchemaMissing(err) {
		return nil, nil
	}
	return nil, err
}

// ReadyAnswer is when a person confirmed a ready call.
type ReadyAnswer struct {
	OdooID  int       `json:"odoo_id"`
	ReadyAt time.Time `json:"ready_at"`
}

// ReadyAnswers returns who confirmed a ready call. Only calls: messages the
// owner wrote stay between them and their employees.
func (s *Store) ReadyAnswers(ctx context.Context, businessID, messageID string) ([]ReadyAnswer, error) {
	var found bool
	if err := s.pool.QueryRow(ctx,
		`SELECT EXISTS (SELECT 1 FROM employee_messages WHERE id = $1 AND business_id = $2 AND action = 'ready')`,
		messageID, businessID).Scan(&found); err != nil {
		return nil, err
	}
	if !found {
		return nil, ErrNotFound
	}
	rows, err := s.pool.Query(ctx,
		`SELECT l.odoo_id, min(r.read_at)
		   FROM employee_message_recipients r
		   JOIN ai.employee_links l ON l.user_id = r.user_id AND l.business_id = $2
		  WHERE r.message_id = $1 AND r.read_at IS NOT NULL
		  GROUP BY l.odoo_id ORDER BY l.odoo_id`, messageID, businessID)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[ReadyAnswer])
	if out == nil {
		out = []ReadyAnswer{}
	}
	return out, err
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
