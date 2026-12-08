package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// Timelapse is one employee's daily screenshot video (ADR 0006).
type Timelapse struct {
	ID              string     `json:"id"`
	BusinessID      string     `json:"business_id"`
	UserID          string     `json:"user_id"`
	Day             string     `json:"day"` // YYYY-MM-DD in the timelapse time zone
	DayStart        time.Time  `json:"day_start"`
	DayEnd          time.Time  `json:"day_end"`
	Status          string     `json:"status"`
	FrameCount      int        `json:"frame_count"`
	FirstShotAt     *time.Time `json:"first_shot_at"`
	LastShotAt      *time.Time `json:"last_shot_at"`
	DurationMS      int64      `json:"duration_ms"`
	ByteSize        int64      `json:"byte_size"`
	Width           *int       `json:"width"`
	Height          *int       `json:"height"`
	StorageProvider string     `json:"storage_provider"`
	StorageKey      *string    `json:"-"`
	ProviderVideoID *string    `json:"-"`
	Attempts        int        `json:"-"`
	Error           *string    `json:"error"`
	BuiltAt         *time.Time `json:"built_at"`
	UpdatedAt       time.Time  `json:"updated_at"`
	// Timeline maps video time to capture time, one entry per screenshot
	// slide, sorted by TMs and Ts. Null for videos built before it existed.
	Timeline []TimelineEntry `json:"timeline"`
}

// TimelineEntry says that from TMs milliseconds into the video, the screenshot
// taken at Ts (unix seconds) is on screen.
type TimelineEntry struct {
	TMs int64 `json:"t_ms"`
	Ts  int64 `json:"ts"`
}

const timelapseColumns = `t.id, t.business_id, t.user_id, to_char(t.day, 'YYYY-MM-DD'), t.day_start, t.day_end,
	t.status, t.frame_count, t.first_shot_at, t.last_shot_at, t.duration_ms, t.byte_size,
	t.width, t.height, t.storage_provider, t.storage_key, t.provider_video_id, t.attempts,
	t.error, t.built_at, t.updated_at, t.timeline`

func scanTimelapse(row pgx.Row) (Timelapse, error) {
	var t Timelapse
	var timeline []byte
	err := row.Scan(&t.ID, &t.BusinessID, &t.UserID, &t.Day, &t.DayStart, &t.DayEnd,
		&t.Status, &t.FrameCount, &t.FirstShotAt, &t.LastShotAt, &t.DurationMS, &t.ByteSize,
		&t.Width, &t.Height, &t.StorageProvider, &t.StorageKey, &t.ProviderVideoID, &t.Attempts,
		&t.Error, &t.BuiltAt, &t.UpdatedAt, &timeline)
	if err == nil && timeline != nil {
		if err := json.Unmarshal(timeline, &t.Timeline); err != nil {
			return t, err
		}
	}
	return t, err
}

// TimelapseCandidate is an employee-day that has screenshots, with the state of
// its video if one exists.
type TimelapseCandidate struct {
	BusinessID string
	UserID     string
	Day        string
	ShotCount  int
	Existing   *Timelapse
}

// TimelapseCandidates groups periodic screenshots taken at or after sinceTs
// into employee-days in the time zone tz, and joins any existing video. Page
// shots are left out: they never go into the video, so they must not make a
// day look like it has new frames.
func (s *Store) TimelapseCandidates(ctx context.Context, tz string, sinceTs int64) ([]TimelapseCandidate, error) {
	rows, err := s.pool.Query(ctx, `
		WITH days AS (
			SELECT business_id, user_id,
			       (to_timestamp(ts) AT TIME ZONE $1)::date AS day,
			       count(*) AS shots
			  FROM screenshots
			 WHERE ts >= $2 AND trigger = 'interval'
			 GROUP BY 1, 2, 3
		)
		SELECT d.business_id, d.user_id, to_char(d.day, 'YYYY-MM-DD'), d.shots, t.id
		  FROM days d
		  LEFT JOIN daily_timelapses t
		    ON t.business_id = d.business_id AND t.user_id = d.user_id AND t.day = d.day
		 ORDER BY d.day, d.business_id, d.user_id`, tz, sinceTs)
	if err != nil {
		return nil, err
	}
	type raw struct {
		c  TimelapseCandidate
		id *string
	}
	var list []raw
	for rows.Next() {
		var r raw
		if err := rows.Scan(&r.c.BusinessID, &r.c.UserID, &r.c.Day, &r.c.ShotCount, &r.id); err != nil {
			rows.Close()
			return nil, err
		}
		list = append(list, r)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]TimelapseCandidate, 0, len(list))
	for _, r := range list {
		if r.id != nil {
			t, err := s.TimelapseByID(ctx, *r.id)
			if err != nil {
				return nil, err
			}
			r.c.Existing = &t
		}
		out = append(out, r.c)
	}
	return out, nil
}

// DayShot is one screenshot that goes into a daily video.
type DayShot struct {
	Ts        int64
	FilePath  string
	DisplayID *int
}

// ScreenshotsForDay lists an employee's periodic screenshots in [from, to),
// oldest first. Page shots are excluded: the day video stays an even,
// interval-paced record.
func (s *Store) ScreenshotsForDay(ctx context.Context, businessID, userID string, from, to int64) ([]DayShot, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT ts, file_path, display_id FROM screenshots
		 WHERE business_id = $1 AND user_id = $2 AND ts >= $3 AND ts < $4
		   AND trigger = 'interval'
		 ORDER BY ts, display_id NULLS FIRST`, businessID, userID, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DayShot{}
	for rows.Next() {
		var d DayShot
		if err := rows.Scan(&d.Ts, &d.FilePath, &d.DisplayID); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// UserLabel returns the name to print on a video's title card.
func (s *Store) UserLabel(ctx context.Context, userID string) (displayName, identifier string, err error) {
	err = s.pool.QueryRow(ctx,
		`SELECT display_name, COALESCE(email, username, '') FROM users WHERE id = $1`, userID).
		Scan(&displayName, &identifier)
	return
}

// BeginTimelapse creates or claims the row for an employee-day and marks it
// processing. It returns the row as it stands after the claim.
func (s *Store) BeginTimelapse(ctx context.Context, businessID, userID, day string, dayStart, dayEnd time.Time) (Timelapse, error) {
	return scanTimelapse(s.pool.QueryRow(ctx, `
		INSERT INTO daily_timelapses AS t (business_id, user_id, day, day_start, day_end, status, attempts)
		VALUES ($1, $2, $3::date, $4, $5, 'processing', 1)
		ON CONFLICT (business_id, user_id, day) DO UPDATE
		   SET status = 'processing', attempts = t.attempts + 1, updated_at = now()
		RETURNING `+timelapseColumns, businessID, userID, day, dayStart, dayEnd))
}

// TimelapseResult is what a finished build records.
type TimelapseResult struct {
	FrameCount      int
	FirstShotAt     time.Time
	LastShotAt      time.Time
	DurationMS      int64
	ByteSize        int64
	Width, Height   int
	SHA256          string
	StorageProvider string
	StorageKey      string
	ProviderVideoID string
	Timeline        []TimelineEntry
}

// FinishTimelapse marks a build ready.
func (s *Store) FinishTimelapse(ctx context.Context, id string, r TimelapseResult) error {
	var timeline []byte // nil → NULL
	if r.Timeline != nil {
		b, err := json.Marshal(r.Timeline)
		if err != nil {
			return err
		}
		timeline = b
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE daily_timelapses
		   SET status = 'ready', frame_count = $2, first_shot_at = $3, last_shot_at = $4,
		       duration_ms = $5, byte_size = $6, width = $7, height = $8, sha256 = $9,
		       storage_provider = $10, storage_key = $11, provider_video_id = NULLIF($12, ''),
		       timeline = $13::jsonb,
		       attempts = 0, error = NULL, built_at = now(), updated_at = now()
		 WHERE id = $1`, id, r.FrameCount, r.FirstShotAt, r.LastShotAt, r.DurationMS, r.ByteSize,
		r.Width, r.Height, r.SHA256, r.StorageProvider, r.StorageKey, r.ProviderVideoID, timeline)
	return err
}

// FailTimelapse records a failed build. A previous ready video stays playable:
// only the status and error change, never the stored file reference.
func (s *Store) FailTimelapse(ctx context.Context, id, reason string, keepReady bool) error {
	status := "failed"
	if keepReady {
		status = "ready"
	}
	_, err := s.pool.Exec(ctx, `
		UPDATE daily_timelapses SET status = $2, error = $3, updated_at = now() WHERE id = $1`,
		id, status, reason)
	return err
}

// TimelapseByID loads one row without any access check. Callers that serve a
// user must use TimelapseForOwner instead.
func (s *Store) TimelapseByID(ctx context.Context, id string) (Timelapse, error) {
	t, err := scanTimelapse(s.pool.QueryRow(ctx,
		`SELECT `+timelapseColumns+` FROM daily_timelapses t WHERE t.id = $1`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return Timelapse{}, ErrNotFound
	}
	return t, err
}

// TimelapseForOwner loads a video only if the caller owns its business.
// ErrNotFound covers both "missing" and "not yours".
func (s *Store) TimelapseForOwner(ctx context.Context, ownerID, id string) (Timelapse, error) {
	t, err := scanTimelapse(s.pool.QueryRow(ctx,
		`SELECT `+timelapseColumns+` FROM daily_timelapses t
		   JOIN businesses b ON b.id = t.business_id
		  WHERE t.id = $1 AND b.owner_user_id = $2`, id, ownerID))
	if errors.Is(err, pgx.ErrNoRows) {
		return Timelapse{}, ErrNotFound
	}
	return t, err
}

// TimelapsesReport lists an employee's videos whose day overlaps [from, to),
// newest first, for businesses the caller owns.
func (s *Store) TimelapsesReport(ctx context.Context, employeeID, ownerID string, from, to int64) ([]Timelapse, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT `+timelapseColumns+` FROM daily_timelapses t
		 WHERE t.user_id = $1
		   AND t.business_id IN (SELECT id FROM businesses WHERE owner_user_id = $2)
		   AND t.day_end > to_timestamp($3) AND t.day_start < to_timestamp($4)
		 ORDER BY t.day DESC LIMIT 62`, employeeID, ownerID, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Timelapse{}
	for rows.Next() {
		t, err := scanTimelapse(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// EmployeeBusinessForOwner returns the business through which the caller owns
// the employee. With several, the first by name wins.
func (s *Store) EmployeeBusinessForOwner(ctx context.Context, ownerID, employeeID string) (string, error) {
	var id string
	err := s.pool.QueryRow(ctx, `
		SELECT b.id FROM businesses b
		  JOIN memberships m ON m.business_id = b.id
		 WHERE b.owner_user_id = $1 AND m.user_id = $2
		 ORDER BY b.name LIMIT 1`, ownerID, employeeID).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrNotFound
	}
	return id, err
}

// ExpiredTimelapses lists videos older than their business's screenshot
// retention, so the video never outlives the images it was built from.
func (s *Store) ExpiredTimelapses(ctx context.Context) ([]Timelapse, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT `+timelapseColumns+` FROM daily_timelapses t
		  JOIN businesses b ON b.id = t.business_id
		 WHERE b.screenshot_retention_days IS NOT NULL
		   AND t.day_end < now() - make_interval(days => b.screenshot_retention_days)`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Timelapse{}
	for rows.Next() {
		t, err := scanTimelapse(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// DeleteTimelapse removes a row after its video was deleted.
func (s *Store) DeleteTimelapse(ctx context.Context, id string) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM daily_timelapses WHERE id = $1`, id)
	return err
}
