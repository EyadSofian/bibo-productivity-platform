package store

import "context"

// DisplaySample is one display-context stretch in a report (ticket 166): what
// one monitor showed, from ts for duration_s. display_index 0 is the primary.
type DisplaySample struct {
	Ts           int64   `json:"ts"`
	DurationS    int     `json:"duration_s"`
	DisplayIndex int     `json:"display_index"`
	IsPrimary    bool    `json:"is_primary"`
	AppName      string  `json:"app_name"`
	WindowTitle  *string `json:"window_title"`
	DeviceID     string  `json:"device_id"`
}

// DisplayReport returns one employee's display samples starting in [from, to),
// in time order. Scoped to businesses the caller owns, like every per-employee
// read.
func (s *Store) DisplayReport(ctx context.Context, employeeID, ownerID string, from, to int64) ([]DisplaySample, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT ts, duration_s, display_index, is_primary, app_name, window_title, device_id::text
		   FROM display_samples
		  WHERE user_id = $1 AND `+ownedFilter+` AND ts >= $3 AND ts < $4
		  ORDER BY ts, display_index`, employeeID, ownerID, from, to)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []DisplaySample{}
	for rows.Next() {
		var d DisplaySample
		if err := rows.Scan(&d.Ts, &d.DurationS, &d.DisplayIndex, &d.IsPrimary, &d.AppName,
			&d.WindowTitle, &d.DeviceID); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}
