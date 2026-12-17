package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

// IsBusinessOwner reports whether ownerID owns businessID.
func (s *Store) IsBusinessOwner(ctx context.Context, ownerID, businessID string) (bool, error) {
	var ok bool
	err := s.pool.QueryRow(ctx,
		`SELECT EXISTS(SELECT 1 FROM businesses WHERE id = $1 AND owner_user_id = $2)`,
		businessID, ownerID).Scan(&ok)
	return ok, err
}

// OwnsEmployee reports whether ownerID owns a business the employee belongs to.
func (s *Store) OwnsEmployee(ctx context.Context, ownerID, employeeID string) (bool, error) {
	var ok bool
	// role IN ('owner','employee') so an owner can also view their own activity.
	err := s.pool.QueryRow(ctx,
		`SELECT EXISTS(
		    SELECT 1 FROM memberships m
		      JOIN businesses b ON b.id = m.business_id
		     WHERE m.user_id = $1 AND m.role IN ('owner','employee') AND b.owner_user_id = $2)`,
		employeeID, ownerID).Scan(&ok)
	return ok, err
}

// RosterEntry is one employee row with rollups for the dashboard roster.
type RosterEntry struct {
	ID               string  `json:"id"`
	Email            string  `json:"email"`
	Username         string  `json:"username"`
	DisplayName      string  `json:"display_name"`
	Role             string  `json:"role"`      // 'owner' (self) | 'employee'
	LastSeen         *int64  `json:"last_seen"` // unix seconds (the web UI expects a number)
	DeviceID         *string `json:"device_id"`
	PresenceState    string  `json:"presence_state"`
	CurrentApp       *string `json:"current_app"`
	CurrentWindow    *string `json:"current_window_title"`
	PresenceSince    *int64  `json:"presence_since"`
	PresenceSeenAt   *int64  `json:"presence_seen_at"`
	SessionStartedAt *int64  `json:"session_started_at"`
	ActiveTodayS     int64   `json:"active_today_s"`
	ActiveYesterdayS int64   `json:"active_yesterday_s"`
	ScreenshotsToday int64   `json:"screenshots_today"`
	ScreenshotsYday  int64   `json:"screenshots_yesterday"`
	// Share of today's active time with keyboard input (0–100); null when no
	// activity today. Keystrokes come in 60s buckets, so this is
	// 60s × buckets-with-input ÷ active seconds, capped at 100.
	FocusPctToday *int64 `json:"focus_pct_today"`
	// Input totals for the window: keystrokes and mouse clicks (counts only).
	KeystrokesToday int64 `json:"keystrokes_today"`
	ClicksToday     int64 `json:"clicks_today"`
	// Idle seconds in the window from the device-state timeline (os_states),
	// clipped to the window exactly as the per-employee states report does.
	IdleTodayS int64 `json:"idle_today_s"`
}

// Roster returns a business's employees with last-seen, active seconds and
// screenshot/keystroke rollups for the [dayStart, dayEnd) window plus the
// preceding day (for the dashboard's vs-yesterday deltas).
func (s *Store) Roster(ctx context.Context, businessID string, dayStart, dayEnd int64) ([]RosterEntry, error) {
	ydayStart := dayStart - 86400
	rows, err := s.pool.Query(ctx, `
		SELECT u.id, COALESCE(u.email, ''), COALESCE(u.username, ''), u.display_name, m.role,
		       (SELECT extract(epoch FROM max(last_seen_at))::bigint
		          FROM devices d WHERE d.user_id = u.id) AS last_seen,
		       live.device_id, COALESCE(live.presence_state, 'offline'),
		       live.current_app, live.current_window_title, live.presence_since,
		       live.presence_seen_at, live.session_started_at,
		       COALESCE((SELECT sum(duration_s) FROM activity_samples a
		                  WHERE a.user_id = u.id AND a.business_id = $1
		                    AND a.ts >= $2 AND a.ts < $3), 0) AS active_today,
		       COALESCE((SELECT sum(duration_s) FROM activity_samples a
		                  WHERE a.user_id = u.id AND a.business_id = $1
		                    AND a.ts >= $4 AND a.ts < $2), 0) AS active_yesterday,
		       (SELECT count(*) FROM screenshots sc
		         WHERE sc.user_id = u.id AND sc.business_id = $1
		           AND sc.ts >= $2 AND sc.ts < $3) AS shots_today,
		       (SELECT count(*) FROM screenshots sc
		         WHERE sc.user_id = u.id AND sc.business_id = $1
		           AND sc.ts >= $4 AND sc.ts < $2) AS shots_yesterday,
		       (SELECT count(*) FROM keystroke_buckets k
		         WHERE k.user_id = u.id AND k.business_id = $1
		           AND k.ts_bucket >= $2 AND k.ts_bucket < $3 AND k.count > 0) AS key_minutes,
		       COALESCE((SELECT sum(k.count) FROM keystroke_buckets k
		                  WHERE k.user_id = u.id AND k.business_id = $1
		                    AND k.ts_bucket >= $2 AND k.ts_bucket < $3), 0) AS keys_today,
		       COALESCE((SELECT sum(k.clicks) FROM keystroke_buckets k
		                  WHERE k.user_id = u.id AND k.business_id = $1
		                    AND k.ts_bucket >= $2 AND k.ts_bucket < $3), 0) AS clicks_today,
		       COALESCE((SELECT sum(LEAST(o.ts + o.duration_s, $3) - GREATEST(o.ts, $2)) FROM os_states o
		                  WHERE o.user_id = u.id AND o.business_id = $1 AND o.state = 'idle'
		                    AND o.ts < $3 AND o.ts + o.duration_s > $2), 0) AS idle_today
		  FROM memberships m
		  JOIN users u ON u.id = m.user_id
		  LEFT JOIN LATERAL (
		    SELECT d.id AS device_id, d.presence_state, d.current_app,
		           d.current_window_title, d.presence_since,
		           extract(epoch FROM d.presence_seen_at)::bigint AS presence_seen_at,
		           extract(epoch FROM d.session_started_at)::bigint AS session_started_at
		      FROM devices d
		     WHERE d.user_id = u.id AND d.business_id = $1
		       AND d.deleted_at IS NULL
		       AND d.presence_seen_at > now() - interval '90 seconds'
		     ORDER BY d.presence_seen_at DESC
		     LIMIT 1
		  ) live ON true
		 WHERE m.business_id = $1 AND m.role IN ('owner','employee')
		 ORDER BY (m.role = 'owner') DESC, u.display_name`, businessID, dayStart, dayEnd, ydayStart)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []RosterEntry{}
	for rows.Next() {
		var e RosterEntry
		var keyMinutes int64
		if err := rows.Scan(&e.ID, &e.Email, &e.Username, &e.DisplayName, &e.Role, &e.LastSeen,
			&e.DeviceID, &e.PresenceState, &e.CurrentApp, &e.CurrentWindow,
			&e.PresenceSince, &e.PresenceSeenAt, &e.SessionStartedAt,
			&e.ActiveTodayS, &e.ActiveYesterdayS, &e.ScreenshotsToday, &e.ScreenshotsYday, &keyMinutes,
			&e.KeystrokesToday, &e.ClicksToday, &e.IdleTodayS); err != nil {
			return nil, err
		}
		if e.ActiveTodayS > 0 {
			pct := keyMinutes * 60 * 100 / e.ActiveTodayS
			if pct > 100 {
				pct = 100
			}
			e.FocusPctToday = &pct
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// All per-employee reads are scoped to businesses the caller owns via this filter,
// so an owner can never read another business's data.
const ownedFilter = `business_id IN (SELECT id FROM businesses WHERE owner_user_id = $2)`

// ActivitySample is one app-usage interval in a report.
type ActivitySample struct {
	Ts          int64   `json:"ts"`
	AppName     string  `json:"app_name"`
	WindowTitle *string `json:"window_title"`
	DurationS   int     `json:"duration_s"`
}

// AppBreakdown is total active seconds per app.
type AppBreakdown struct {
	AppName   string `json:"app_name"`
	DurationS int64  `json:"duration_s"`
}

// ActivityReport returns the timeline samples plus a per-app breakdown.
func (s *Store) ActivityReport(ctx context.Context, employeeID, ownerID string, from, to int64) ([]ActivitySample, []AppBreakdown, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT ts, app_name, window_title, duration_s
		   FROM activity_samples
		  WHERE user_id = $1 AND `+ownedFilter+` AND ts >= $3 AND ts < $4
		  ORDER BY ts`, employeeID, ownerID, from, to)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()

	samples := []ActivitySample{}
	for rows.Next() {
		var a ActivitySample
		if err := rows.Scan(&a.Ts, &a.AppName, &a.WindowTitle, &a.DurationS); err != nil {
			return nil, nil, err
		}
		samples = append(samples, a)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}

	brk, err := s.pool.Query(ctx,
		`SELECT app_name, sum(duration_s)
		   FROM activity_samples
		  WHERE user_id = $1 AND `+ownedFilter+` AND ts >= $3 AND ts < $4
		  GROUP BY app_name ORDER BY sum(duration_s) DESC`, employeeID, ownerID, from, to)
	if err != nil {
		return nil, nil, err
	}
	defer brk.Close()

	breakdown := []AppBreakdown{}
	for brk.Next() {
		var b AppBreakdown
		if err := brk.Scan(&b.AppName, &b.DurationS); err != nil {
			return nil, nil, err
		}
		breakdown = append(breakdown, b)
	}
	return samples, breakdown, brk.Err()
}

// KeystrokeBucket is one minute of input counts in a report: keystrokes plus
// mouse clicks, scroll events and pointer travel. Counts only — never keys or
// pointer positions.
type KeystrokeBucket struct {
	TsBucket int64 `json:"ts_bucket"`
	Count    int   `json:"count"`
	Clicks   int   `json:"clicks"`
	Scrolls  int   `json:"scrolls"`
	MousePx  int64 `json:"mouse_px"`
}

// KeystrokesReport returns input count buckets in range (counts only — never keys).
func (s *Store) KeystrokesReport(ctx context.Context, employeeID, ownerID string, from, to int64) ([]KeystrokeBucket, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT ts_bucket, count, clicks, scrolls, mouse_px FROM keystroke_buckets
		  WHERE user_id = $1 AND `+ownedFilter+` AND ts_bucket >= $3 AND ts_bucket < $4
		  ORDER BY ts_bucket`, employeeID, ownerID, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []KeystrokeBucket{}
	for rows.Next() {
		var b KeystrokeBucket
		if err := rows.Scan(&b.TsBucket, &b.Count, &b.Clicks, &b.Scrolls, &b.MousePx); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

// BrowserVisit is one page visit in a report.
type BrowserVisit struct {
	DeviceID  string  `json:"device_id"`
	Ts        int64   `json:"ts"`
	URL       string  `json:"url"`
	Domain    *string `json:"domain"`
	PageTitle *string `json:"page_title"`
	Browser   *string `json:"browser"`
	DurationS int     `json:"duration_s"`
	// ShotID is the client_uuid of the page screenshot taken for this visit
	// (served by GET /v1/screenshots/:client_uuid), or null when there is none.
	ShotID *string `json:"shot_id"`
}

// pageShotSlackS is how far (seconds) before a visit starts or after it ends a
// page screenshot may be taken and still belong to that visit.
const pageShotSlackS = 120

// BrowserReport returns page visits in range, most recent first. Each visit
// carries the page screenshot closest to its start: same user and business,
// trigger 'page', the exact same URL, taken within pageShotSlackS of the visit.
func (s *Store) BrowserReport(ctx context.Context, employeeID, ownerID string, from, to int64) ([]BrowserVisit, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT v.device_id, v.ts, v.url, v.domain, v.page_title, v.browser, v.duration_s, shot.client_uuid::text
		   FROM browser_visits v
		   LEFT JOIN LATERAL (
		     SELECT sc.client_uuid FROM screenshots sc
		      WHERE sc.user_id = v.user_id AND sc.business_id = v.business_id
		        AND sc.device_id = v.device_id AND sc.trigger = 'page' AND sc.page_url = v.url
		        AND sc.ts BETWEEN v.ts - $5 AND v.ts + v.duration_s + $5
		      ORDER BY abs(sc.ts - v.ts), sc.ts, sc.id
		      LIMIT 1
		   ) shot ON true
		  WHERE v.user_id = $1
		    AND v.business_id IN (SELECT id FROM businesses WHERE owner_user_id = $2)
		    AND v.ts >= $3 AND v.ts < $4
		  ORDER BY v.ts DESC`, employeeID, ownerID, from, to, int64(pageShotSlackS))
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []BrowserVisit{}
	for rows.Next() {
		var v BrowserVisit
		if err := rows.Scan(&v.DeviceID, &v.Ts, &v.URL, &v.Domain, &v.PageTitle, &v.Browser, &v.DurationS, &v.ShotID); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// ScreenshotMeta is screenshot metadata in a report (no bytes).
type ScreenshotMeta struct {
	ClientUUID string `json:"client_uuid"`
	DeviceID   string `json:"device_id"`
	Ts         int64  `json:"ts"`
	ReceivedAt int64  `json:"received_at"`
	ByteSize   int    `json:"byte_size"`
	Width      *int   `json:"width"`
	Height     *int   `json:"height"`
	DisplayID  *int   `json:"display_id"`
	// Trigger is "interval" (periodic capture) or "page" (taken after the
	// employee opened PageURL). PageURL and PageTitle are null for interval shots.
	Trigger   string  `json:"trigger"`
	PageURL   *string `json:"page_url"`
	PageTitle *string `json:"page_title"`
}

// ScreenshotsReport returns paginated screenshot metadata, most recent first.
func (s *Store) ScreenshotsReport(ctx context.Context, employeeID, ownerID, deviceID string, from, to int64, limit, offset int) ([]ScreenshotMeta, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT client_uuid, device_id, ts, extract(epoch FROM received_at)::bigint,
		        byte_size, width, height, display_id, trigger, page_url, page_title FROM screenshots
		  WHERE user_id = $1 AND `+ownedFilter+` AND ts >= $3 AND ts < $4
		    AND (NULLIF($7, '') IS NULL OR device_id = NULLIF($7, '')::uuid)
		  ORDER BY ts DESC, id DESC LIMIT $5 OFFSET $6`, employeeID, ownerID, from, to, limit, offset, deviceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []ScreenshotMeta{}
	for rows.Next() {
		var m ScreenshotMeta
		if err := rows.Scan(&m.ClientUUID, &m.DeviceID, &m.Ts, &m.ReceivedAt,
			&m.ByteSize, &m.Width, &m.Height, &m.DisplayID, &m.Trigger, &m.PageURL, &m.PageTitle); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// ScreenshotPathForOwner returns the stored file path for a screenshot the caller is
// authorized to view (it belongs to a business they own). ErrNotFound otherwise — we
// don't distinguish "missing" from "not yours", to avoid leaking existence.
func (s *Store) ScreenshotPathForOwner(ctx context.Context, ownerID, clientUUID string) (string, error) {
	var path string
	err := s.pool.QueryRow(ctx,
		`SELECT s.file_path FROM screenshots s
		   JOIN businesses b ON b.id = s.business_id
		  WHERE s.client_uuid = $1 AND b.owner_user_id = $2`,
		clientUUID, ownerID).Scan(&path)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrNotFound
	}
	return path, err
}
