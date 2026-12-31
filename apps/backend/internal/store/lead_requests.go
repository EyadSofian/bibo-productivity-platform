package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	leadRequestsShown = 24 * time.Hour
	// maxLeadRequestsPerHour stops a stuck or scripted client, not a person.
	maxLeadRequestsPerHour = 20
	// leadStockAge is how long the distribution system's word on fresh leads holds.
	leadStockAge = 10 * time.Minute
)

var (
	ErrNoFreshLeads = errors.New("no fresh leads")
	ErrTooMany      = errors.New("too many requests")
	ErrNotOpen      = errors.New("not open")
)

// LeadPerson is someone the distribution system hands leads to.
type LeadPerson struct {
	OdooID  int      `json:"odoo_id"`
	Courses []string `json:"courses"`
	// Fresh is whether undistributed leads wait in their courses.
	Fresh bool `json:"fresh"`
}

// LeadRequest is one request, as its employee sees it.
type LeadRequest struct {
	ID         string     `json:"id"`
	Kind       string     `json:"kind"`
	State      string     `json:"state"`
	CreatedAt  time.Time  `json:"created_at"`
	AnsweredAt *time.Time `json:"answered_at"`
}

// OwnLeads is what the bubble's leads tab shows.
type OwnLeads struct {
	Courses  []string      `json:"courses"`
	Requests []LeadRequest `json:"requests"`
}

// OdooLeadRequest is a request as the distribution system sees it.
type OdooLeadRequest struct {
	ID         string     `json:"id"`
	OdooID     int        `json:"odoo_id"`
	Kind       string     `json:"kind"`
	State      string     `json:"state"`
	CreatedAt  time.Time  `json:"created_at"`
	AnsweredAt *time.Time `json:"answered_at"`
}

// SetLeadPeople replaces the list of people who may ask for leads.
func (s *Store) SetLeadPeople(ctx context.Context, businessID string, people []LeadPerson) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	// Two reports at once would both insert the same people.
	if _, err := tx.Exec(ctx, `SELECT 1 FROM businesses WHERE id = $1 FOR UPDATE`, businessID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM lead_people WHERE business_id = $1`, businessID); err != nil {
		return err
	}
	rows := make([][]any, len(people))
	for i, p := range people {
		rows[i] = []any{businessID, p.OdooID, append([]string{}, p.Courses...), p.Fresh}
	}
	if _, err := tx.CopyFrom(ctx, pgx.Identifier{"lead_people"}, []string{"business_id", "odoo_id", "courses", "fresh"}, pgx.CopyFromRows(rows)); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// leadPerson finds the caller on that list. known is false when its word on fresh
// leads is too old to turn anyone away with.
func (s *Store) leadPerson(ctx context.Context, userID, businessID string) (p LeadPerson, known bool, err error) {
	err = s.pool.QueryRow(ctx,
		`SELECT p.odoo_id, p.courses, p.fresh, p.updated_at > now() - $3::interval
		   FROM ai.employee_links l
		   JOIN lead_people p ON p.business_id = l.business_id AND p.odoo_id = l.odoo_id
		   JOIN memberships m ON m.user_id = l.user_id AND m.business_id = l.business_id
		    AND m.role = 'employee' AND m.status = 'active'
		  WHERE l.user_id = $1 AND l.business_id = $2 ORDER BY p.odoo_id LIMIT 1`,
		userID, businessID, leadStockAge).Scan(&p.OdooID, &p.Courses, &p.Fresh, &known)
	if errors.Is(err, pgx.ErrNoRows) || aiSchemaMissing(err) {
		return p, false, ErrNotFound
	}
	return p, known, err
}

// LeadsFor returns the caller's courses and requests, or nil when the
// distribution system does not hand them leads.
func (s *Store) LeadsFor(ctx context.Context, userID, businessID string) (*OwnLeads, error) {
	p, _, err := s.leadPerson(ctx, userID, businessID)
	if errors.Is(err, ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx,
		`SELECT id::text, kind, state, created_at, answered_at FROM lead_requests
		  WHERE business_id = $1 AND user_id = $2
		    AND (state = 'open' OR coalesce(answered_at, created_at) > now() - $3::interval)
		  ORDER BY created_at DESC LIMIT 20`, businessID, userID, leadRequestsShown)
	if err != nil {
		return nil, err
	}
	requests, err := pgx.CollectRows(rows, pgx.RowToStructByPos[LeadRequest])
	if requests == nil {
		requests = []LeadRequest{}
	}
	return &OwnLeads{Courses: p.Courses, Requests: requests}, err
}

// RequestLeads records what the caller asks for. Asking again while the first is
// open changes nothing. ErrNoFreshLeads when none wait in their courses.
func (s *Store) RequestLeads(ctx context.Context, userID, businessID, kind string) error {
	p, known, err := s.leadPerson(ctx, userID, businessID)
	if err != nil {
		return err
	}
	if kind == "fresh" && known && !p.Fresh {
		return ErrNoFreshLeads
	}
	var recent int
	if err := s.pool.QueryRow(ctx,
		`SELECT count(*) FROM lead_requests WHERE business_id = $1 AND user_id = $2 AND created_at > now() - interval '1 hour'`,
		businessID, userID).Scan(&recent); err != nil {
		return err
	}
	if recent >= maxLeadRequestsPerHour {
		return ErrTooMany
	}
	_, err = s.pool.Exec(ctx,
		`INSERT INTO lead_requests (business_id, user_id, kind) VALUES ($1, $2, $3)
		 ON CONFLICT (business_id, user_id, kind) WHERE state = 'open' DO NOTHING`, businessID, userID, kind)
	return err
}

// CancelLeadRequest takes back the caller's own open request.
func (s *Store) CancelLeadRequest(ctx context.Context, userID, businessID, id string) error {
	ct, err := s.pool.Exec(ctx,
		`UPDATE lead_requests SET state = 'cancelled', answered_at = now()
		  WHERE id = $1 AND user_id = $2 AND business_id = $3 AND state = 'open'`, id, userID, businessID)
	if err == nil && ct.RowsAffected() == 0 {
		return ErrNotFound
	}
	return err
}

// LeadRequests lists every open request of a business and those of the last day,
// newest first.
func (s *Store) LeadRequests(ctx context.Context, businessID string) ([]OdooLeadRequest, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT r.id::text, l.odoo_id, r.kind, r.state, r.created_at, r.answered_at
		   FROM lead_requests r
		   JOIN LATERAL (SELECT min(odoo_id) AS odoo_id FROM ai.employee_links
		                  WHERE user_id = r.user_id AND business_id = r.business_id) l ON l.odoo_id IS NOT NULL
		  WHERE r.business_id = $1 AND (r.state = 'open' OR r.created_at > now() - $2::interval)
		  ORDER BY r.created_at DESC LIMIT 500`, businessID, leadRequestsShown)
	var out []OdooLeadRequest
	if err == nil {
		out, err = pgx.CollectRows(rows, pgx.RowToStructByPos[OdooLeadRequest])
	}
	if aiSchemaMissing(err) {
		err = nil
	}
	if out == nil {
		out = []OdooLeadRequest{}
	}
	return out, err
}

// AnswerLeadRequest closes an open request and returns who asked. ErrNotOpen when
// it was answered or taken back first.
func (s *Store) AnswerLeadRequest(ctx context.Context, businessID, id, state string) (string, error) {
	var userID string
	err := s.pool.QueryRow(ctx,
		`UPDATE lead_requests SET state = $3, answered_at = now()
		  WHERE id = $1 AND business_id = $2 AND state = 'open' RETURNING user_id::text`, id, businessID, state).Scan(&userID)
	if !errors.Is(err, pgx.ErrNoRows) {
		return userID, err
	}
	var exists bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM lead_requests WHERE id = $1 AND business_id = $2)`, id, businessID).Scan(&exists); err != nil {
		return "", err
	}
	if exists {
		return "", ErrNotOpen
	}
	return "", ErrNotFound
}
