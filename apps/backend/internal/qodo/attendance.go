package qodo

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"sort"
	"time"
	_ "time/tzdata" // the fingerprint clocks are Cairo's, whatever the image ships

	"ctracking/backend/internal/obs"
)

const (
	// AttendanceDays is how far back the bubble's calendar goes.
	AttendanceDays = 28
	// attendanceFor is how long an answer is served before it is asked again.
	attendanceFor = 5 * time.Minute
	// attendanceTimeout bounds one refresh: Qodo itself reads the fingerprint
	// service and Odoo. The feed never waits this long (see attendanceWait).
	attendanceTimeout = 40 * time.Second
	// attendanceKept is how long the last good answer outlives an outage.
	attendanceKept = 12 * time.Hour
)

var (
	// ErrNoRecord: Qodo has no HR file or no fingerprint record for this person.
	ErrNoRecord = errors.New("no Qodo attendance record")
	errNotReady = errors.New("Qodo attendance is not ready yet")

	cairo = mustZone("Africa/Cairo")
	// attendanceWait is what a feed gives a first answer before going on without it.
	attendanceWait = 3 * time.Second
)

func mustZone(name string) *time.Location {
	zone, err := time.LoadLocation(name)
	if err != nil {
		panic(err)
	}
	return zone
}

// Day is one day as the bubble draws it, the same shape apps/ai/bibo_ai/hr.py writes.
type Day struct {
	Date    string  `json:"date"`
	State   string  `json:"state"` // present | leave | holiday | off | none | waiting | unknown
	FirstIn *string `json:"first_in"`
	LastOut *string `json:"last_out"`
	Minutes int     `json:"minutes"`
	Open    bool    `json:"open"` // punched in, and not out since
	Note    string  `json:"note"`
}

// Attendance is a person's own fingerprint days, newest first.
type Attendance struct {
	At   time.Time `json:"at"`
	Days []Day     `json:"days"`
}

type attendanceEntry struct {
	good    *Attendance
	goodAt  time.Time
	err     error
	triedAt time.Time
	running chan struct{} // closed when the refresh under way ends
}

// Attendance returns the person's last days from the fingerprint devices, as Qodo
// lays approved leave over them. It refreshes behind the caller's back: a slow or
// absent Qodo costs a feed a few seconds once, never each time.
func (c *Client) Attendance(ctx context.Context, email string) (*Attendance, error) {
	c.mu.Lock()
	now := c.now()
	for key, e := range c.days {
		if e.running == nil && now.Sub(e.triedAt) >= attendanceKept {
			delete(c.days, key)
		}
	}
	e := c.days[email]
	if e == nil {
		e = &attendanceEntry{}
		c.days[email] = e
	}
	if e.running == nil && (e.triedAt.IsZero() || now.Sub(e.triedAt) >= attendanceFor) {
		e.running = make(chan struct{})
		go c.refreshAttendance(email, e, e.running)
	}
	running, first := e.running, e.triedAt.IsZero()
	c.mu.Unlock()

	if first && running != nil {
		select {
		case <-running:
		case <-time.After(attendanceWait):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	switch {
	case errors.Is(e.err, ErrNoAccount) || errors.Is(e.err, ErrNoRecord):
		return nil, e.err
	case e.good != nil && now.Sub(e.goodAt) < attendanceKept:
		return e.good, nil
	case e.err != nil:
		return nil, e.err
	}
	return nil, errNotReady
}

func (c *Client) refreshAttendance(email string, e *attendanceEntry, done chan struct{}) {
	ctx, cancel := context.WithTimeout(context.Background(), attendanceTimeout)
	defer cancel()
	got, err := c.readAttendance(ctx, email)
	// Whether the link works, without saying whose record it was.
	if err != nil {
		obs.Info("qodo attendance", "result", err.Error())
	} else {
		present := 0
		for _, d := range got.Days {
			if d.State == "present" {
				present++
			}
		}
		obs.Info("qodo attendance", "result", "ok", "days", len(got.Days), "present", present, "until", got.At.Format(time.RFC3339))
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	e.triedAt, e.err, e.running = c.now(), err, nil
	if err == nil {
		e.good, e.goodAt = got, e.triedAt
	}
	close(done)
}

type qodoDay struct {
	Date    string            `json:"date"`
	Status  string            `json:"status"`
	First   *string           `json:"first"`
	Last    *string           `json:"last"`
	Worked  *float64          `json:"worked"`
	Punches []json.RawMessage `json:"punches"`
	TimeOff *struct {
		Type     string `json:"type"`
		Approved bool   `json:"approved"`
	} `json:"timeOff"`
}

type qodoMonth struct {
	Linked    bool  `json:"linked"`
	Connected *bool `json:"connected"`
	Found     *bool `json:"found"`
	Range     struct {
		DataUntil *string `json:"dataUntil"`
	} `json:"range"`
	Days []qodoDay `json:"days"`
}

// readAttendance asks for the one or two months the last AttendanceDays touch.
func (c *Client) readAttendance(ctx context.Context, email string) (*Attendance, error) {
	now := c.now().In(cairo)
	oldest := now.AddDate(0, 0, 1-AttendanceDays)
	months := []string{now.Format("2006-01")}
	if m := oldest.Format("2006-01"); m != months[0] {
		months = append(months, m)
	}
	var days []qodoDay
	at := now
	for i, month := range months {
		var out qodoMonth
		if err := c.ask(ctx, email, map[string]string{"op": "attendance", "month": month}, &out); err != nil {
			return nil, err
		}
		if !out.Linked {
			return nil, ErrNoRecord
		}
		if out.Connected == nil || !*out.Connected {
			return nil, errors.New("Qodo cannot reach the fingerprint service")
		}
		if out.Found == nil || !*out.Found {
			return nil, ErrNoRecord
		}
		if i == 0 && out.Range.DataUntil != nil {
			// The newest punch that arrived, so a stopped sync does not read as fresh.
			if t, err := time.ParseInLocation("2006-01-02T15:04:05", *out.Range.DataUntil, cairo); err == nil && t.Before(at) {
				at = t
			}
		}
		days = append(days, out.Days...)
	}
	return &Attendance{At: at, Days: bubbleDays(days, oldest.Format(time.DateOnly), now.Format(time.DateOnly))}, nil
}

// bubbleDays keeps the days from oldest to today, newest first, without gaps: the
// calendar places days by position.
func bubbleDays(in []qodoDay, oldest, today string) []Day {
	byDate := map[string]Day{}
	var dates []string
	for _, d := range in {
		if d.Date < oldest || d.Date > today {
			continue
		}
		if _, err := time.Parse(time.DateOnly, d.Date); err != nil {
			continue
		}
		byDate[d.Date] = bubbleDay(d, today)
		dates = append(dates, d.Date)
	}
	out := []Day{}
	if len(dates) == 0 {
		return out
	}
	sort.Strings(dates)
	day, _ := time.Parse(time.DateOnly, dates[len(dates)-1])
	for ; day.Format(time.DateOnly) >= dates[0]; day = day.AddDate(0, 0, -1) {
		iso := day.Format(time.DateOnly)
		d, ok := byDate[iso]
		if !ok {
			d = Day{Date: iso, State: "unknown"}
		}
		out = append(out, d)
	}
	return out
}

func bubbleDay(d qodoDay, today string) Day {
	out := Day{Date: d.Date, State: "unknown"}
	if d.TimeOff != nil && d.TimeOff.Approved {
		out.Note = d.TimeOff.Type
	}
	if in := punchTime(d.Date, d.First); in != nil {
		out.State, out.FirstIn = "present", in
		// An odd number of punches today: they came back in.
		out.Open = d.Date == today && len(d.Punches)%2 == 1
		if !out.Open {
			out.LastOut = punchTime(d.Date, d.Last)
		}
		if d.Worked != nil {
			out.Minutes = int(math.Round(*d.Worked))
		}
		return out
	}
	switch d.Status {
	case "leave", "away":
		out.State = "leave"
	case "holiday", "off":
		out.State = d.Status
	case "absent":
		out.State = "none"
	case "pending":
		// "Not yet" is about today; on an older day it means the sync stopped there.
		if d.Date == today {
			out.State = "waiting"
		}
	}
	return out
}

func punchTime(date string, clock *string) *string {
	if clock == nil {
		return nil
	}
	t, err := time.ParseInLocation("2006-01-02 15:04:05", date+" "+*clock, cairo)
	if err != nil {
		return nil
	}
	iso := t.Format(time.RFC3339)
	return &iso
}
