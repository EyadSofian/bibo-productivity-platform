package store

import "context"

// BackgroundSample is one background-work stretch in a report (ticket 168): a
// known work process that used the CPU from ts for duration_s. kind is ai_agent,
// dev, render, call or voice; process a normalized name ("Claude Code").
type BackgroundSample struct {
	Ts        int64   `json:"ts"`
	DurationS int     `json:"duration_s"`
	Kind      string  `json:"kind"`
	Process   string  `json:"process"`
	CPUPct    float64 `json:"cpu_pct"`
	DeviceID  string  `json:"device_id"`
}

// BackgroundReport returns one employee's background samples starting in
// [from, to), in time order. Scoped to businesses the caller owns, like every
// per-employee read.
func (s *Store) BackgroundReport(ctx context.Context, employeeID, ownerID string, from, to int64) ([]BackgroundSample, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT ts, duration_s, kind, process, cpu_pct::float8, device_id::text
		   FROM background_samples
		  WHERE user_id = $1 AND `+ownedFilter+` AND ts >= $3 AND ts < $4
		  ORDER BY ts, kind, process`, employeeID, ownerID, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []BackgroundSample{}
	for rows.Next() {
		var b BackgroundSample
		if err := rows.Scan(&b.Ts, &b.DurationS, &b.Kind, &b.Process, &b.CPUPct, &b.DeviceID); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}
