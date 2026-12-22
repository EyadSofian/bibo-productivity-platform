package store

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// AISummary is one employee-day analysed by the AI service (apps/ai), read
// from its schema. The AI service builds and refreshes these on its own
// schedule; the backend only reads them, so opening a page never costs a
// model call.
type AISummary struct {
	Day      string          `json:"day"`
	Language string          `json:"language"`
	Final    bool            `json:"final"`
	BuiltAt  time.Time       `json:"built_at"`
	Report   json.RawMessage `json:"report"`
}

// aiSummaryZone is the AI service's day boundary (AI_TIMEZONE).
const aiSummaryZone = "Africa/Cairo"

// AISummaries returns the stored AI day reports for an employee whose business
// the caller owns, for the days touching [from, to), newest first. One row per
// day, preferring `lang` when both languages exist. A database without the AI
// schema (local dev, tests) yields no rows rather than an error.
func (s *Store) AISummaries(ctx context.Context, employeeID, ownerID string, from, to int64, lang string) ([]AISummary, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT DISTINCT ON (r.day) r.day::text, r.language, r.final, r.built_at, r.report
		   FROM ai.daily_reports r
		  WHERE r.user_id = $1
		    AND r.business_id IN (SELECT id FROM businesses WHERE owner_user_id = $2)
		    AND r.day >= (to_timestamp($3) AT TIME ZONE $5)::date
		    AND r.day <= (to_timestamp($4 - 1) AT TIME ZONE $5)::date
		  ORDER BY r.day DESC, (r.language = $6) DESC, r.built_at DESC
		  LIMIT 62`,
		employeeID, ownerID, from, to, aiSummaryZone, lang)
	if err != nil {
		if aiSchemaMissing(err) {
			return []AISummary{}, nil
		}
		return nil, err
	}
	defer rows.Close()

	out := []AISummary{}
	for rows.Next() {
		var a AISummary
		if err := rows.Scan(&a.Day, &a.Language, &a.Final, &a.BuiltAt, &a.Report); err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// WorkItem is one piece of work the AI layer recognised in a person's own day.
type WorkItem struct {
	Title   string `json:"title"`
	Detail  string `json:"detail"`
	Minutes int    `json:"minutes"`
	First   string `json:"first"`
	Last    string `json:"last"`
	// Opened is the files, pages and conversations this work was seen in.
	Opened []WorkSource `json:"evidence"`
}

// WorkSource is one window or page the person had open for a piece of work.
type WorkSource struct {
	Source  string `json:"source"`
	Title   string `json:"title"`
	Minutes int    `json:"minutes"`
}

// OwnWork returns, in the order it started, what the caller worked on during the latest analysed day that
// touches [from, to), and when that analysis was built (nil when there is none).
//
// This is what an employee sees about themselves, so it carries only what was
// done, where and for how long. The score, verdict, concerns and role assessment in the
// same report are written for the owner and must not be added here.
func (s *Store) OwnWork(ctx context.Context, userID string, from, to int64, lang string) ([]WorkItem, *time.Time, error) {
	var tasks []byte
	var builtAt time.Time
	err := s.pool.QueryRow(ctx,
		`SELECT COALESCE(r.report #> '{work,tasks}', '[]'::jsonb), r.built_at
		   FROM ai.daily_reports r
		   JOIN memberships m ON m.business_id = r.business_id AND m.user_id = r.user_id
		  WHERE r.user_id = $1
		    AND r.day >= (to_timestamp($2) AT TIME ZONE $4)::date
		    AND r.day <= (to_timestamp($3 - 1) AT TIME ZONE $4)::date
		  ORDER BY r.day DESC, (r.language = $5) DESC, r.built_at DESC
		  LIMIT 1`,
		userID, from, to, aiSummaryZone, lang).Scan(&tasks, &builtAt)
	if errors.Is(err, pgx.ErrNoRows) || aiSchemaMissing(err) {
		return []WorkItem{}, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	var parsed []struct {
		WorkItem
		Relation string `json:"relation"`
	}
	if err := json.Unmarshal(tasks, &parsed); err != nil {
		return nil, nil, err
	}
	out := []WorkItem{}
	for _, t := range parsed {
		if t.Relation != "non_work" {
			if t.Opened == nil {
				t.Opened = []WorkSource{}
			}
			out = append(out, t.WorkItem)
		}
	}
	slices.SortStableFunc(out, func(a, b WorkItem) int { return strings.Compare(a.First, b.First) })
	return out, &builtAt, nil
}

// aiSchemaMissing: undefined table or schema, i.e. the AI layer is not installed.
func aiSchemaMissing(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && (pgErr.Code == "42P01" || pgErr.Code == "3F000")
}
