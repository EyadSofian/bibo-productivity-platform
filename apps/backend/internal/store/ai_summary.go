package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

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
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && (pgErr.Code == "42P01" || pgErr.Code == "3F000") {
			return []AISummary{}, nil // undefined table / schema: AI layer not installed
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
