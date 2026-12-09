package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// AgentKeyBusiness resolves a BiBo AI agent key (the Bearer token issued by
// `python -m bibo_ai.keys create`, stored only as its SHA-256 in
// ai.mcp_keys) to the business it was issued for. Revoked keys, unknown keys
// and a database without the ai schema all answer ErrNotFound.
func (s *Store) AgentKeyBusiness(ctx context.Context, token string) (string, error) {
	if token == "" {
		return "", ErrNotFound
	}
	sum := sha256.Sum256([]byte(token))
	var businessID string
	err := s.pool.QueryRow(ctx,
		`SELECT business_id::text FROM ai.mcp_keys
		  WHERE token_sha256 = $1 AND revoked_at IS NULL`,
		hex.EncodeToString(sum[:])).Scan(&businessID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrNotFound
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && (pgErr.Code == "42P01" || pgErr.Code == "3F000") {
		// undefined_table / invalid_schema_name: this deployment has no BiBo AI.
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	_, _ = s.pool.Exec(ctx, `UPDATE ai.mcp_keys SET last_used_at = now() WHERE token_sha256 = $1`, hex.EncodeToString(sum[:]))
	return businessID, nil
}

// AgentScreenshot is one screenshot's metadata as an agent sees it: never the
// storage path, never another business's rows.
type AgentScreenshot struct {
	ClientUUID string  `json:"id"`
	TS         int64   `json:"ts"`
	Trigger    string  `json:"trigger"`
	PageURL    *string `json:"page_url,omitempty"`
	PageTitle  *string `json:"page_title,omitempty"`
	Width      *int    `json:"width,omitempty"`
	Height     *int    `json:"height,omitempty"`
}

// AgentScreenshots lists one person's screenshots in [from, to] (unix seconds)
// within the agent key's business, oldest first.
func (s *Store) AgentScreenshots(ctx context.Context, businessID, userID string, from, to int64, limit int) ([]AgentScreenshot, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT client_uuid::text, ts, trigger, page_url, page_title, width, height
		   FROM screenshots
		  WHERE business_id = $1 AND user_id = $2 AND ts BETWEEN $3 AND $4
		  ORDER BY ts
		  LIMIT $5`,
		businessID, userID, from, to, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AgentScreenshot{}
	for rows.Next() {
		var shot AgentScreenshot
		if err := rows.Scan(&shot.ClientUUID, &shot.TS, &shot.Trigger, &shot.PageURL, &shot.PageTitle, &shot.Width, &shot.Height); err != nil {
			return nil, err
		}
		out = append(out, shot)
	}
	return out, rows.Err()
}

// ScreenshotPathByUUID returns a screenshot's stored file path. Callers must
// have authorised the request already (a signed agent link).
func (s *Store) ScreenshotPathByUUID(ctx context.Context, clientUUID string) (string, error) {
	var path string
	err := s.pool.QueryRow(ctx, `SELECT file_path FROM screenshots WHERE client_uuid = $1`, clientUUID).Scan(&path)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrNotFound
	}
	return path, err
}
