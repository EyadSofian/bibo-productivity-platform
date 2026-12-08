package timelapse

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"

	"ctracking/backend/internal/filestore"
	"ctracking/backend/internal/obs"
	"ctracking/backend/internal/store"
)

// Config tunes the daily video job.
type Config struct {
	Location *time.Location // calendar days are cut in this zone
	Every    time.Duration  // how often the scheduler looks for work
	Lookback int            // days back the scheduler considers
	// TodayRefresh is the minimum age of today's video before it is rebuilt
	// with newer screenshots, so today's video stays close to live without
	// re-encoding on every upload.
	TodayRefresh time.Duration
	MinShots     int // fewer screenshots than this makes no video
	MaxAttempts  int // a day that keeps failing is left alone after this
	Timing       Timing
	Encoder      Encoder
}

// DefaultConfig is used in production unless overridden by environment.
func DefaultConfig(loc *time.Location) Config {
	return Config{
		Location:     loc,
		Every:        10 * time.Minute,
		Lookback:     3,
		TodayRefresh: 30 * time.Minute,
		MinShots:     2,
		MaxAttempts:  3,
		Timing:       DefaultTiming,
		Encoder:      DefaultEncoder,
	}
}

// Service builds, stores and expires daily videos. One worker encodes at a
// time: ffmpeg is CPU-bound and shares the server with the API.
type Service struct {
	cfg    Config
	store  *store.Store
	shots  *filestore.Store
	videos VideoStore
	tmpDir string

	queue   chan job
	mu      sync.Mutex
	pending map[job]bool
}

type job struct{ business, user, day string }

// New builds the service. tmpDir must be on the same filesystem as a local
// video store so finished files are renamed, not copied.
func New(cfg Config, st *store.Store, shots *filestore.Store, videos VideoStore, tmpDir string) *Service {
	return &Service{
		cfg: cfg, store: st, shots: shots, videos: videos, tmpDir: tmpDir,
		queue: make(chan job, 256), pending: map[job]bool{},
	}
}

// Enabled reports whether videos can be built on this server.
func (s *Service) Enabled() bool { return s != nil && s.cfg.Encoder.Available() }

// Location is the zone calendar days are cut in.
func (s *Service) Location() *time.Location { return s.cfg.Location }

// Start runs the worker and the scheduler until ctx ends.
func (s *Service) Start(ctx context.Context) {
	if !s.cfg.Encoder.Available() {
		obs.Warn("timelapse: ffmpeg not found; daily videos disabled", "ffmpeg", s.cfg.Encoder.FFmpeg)
		return
	}
	go s.worker(ctx)
	go func() {
		// Let the server finish starting before the first scan.
		timer := time.NewTimer(time.Minute)
		defer timer.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
				s.Scan(ctx)
				s.Expire(ctx)
				timer.Reset(s.cfg.Every)
			}
		}
	}()
}

// Enqueue asks for a (re)build of one employee-day. It returns false when the
// day is already queued or the queue is full.
func (s *Service) Enqueue(businessID, userID, day string) bool {
	j := job{businessID, userID, day}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pending[j] {
		return false
	}
	select {
	case s.queue <- j:
		s.pending[j] = true
		return true
	default:
		return false
	}
}

func (s *Service) worker(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case j := <-s.queue:
			s.mu.Lock()
			delete(s.pending, j)
			s.mu.Unlock()
			start := time.Now()
			t, err := s.Build(ctx, j.business, j.user, j.day)
			if err != nil {
				obs.Error("timelapse: build failed", "business_id", j.business, "user_id", j.user, "day", j.day, "err", err)
				continue
			}
			obs.Info("timelapse: built", "business_id", j.business, "user_id", j.user, "day", j.day,
				"frames", t.FrameCount, "bytes", t.ByteSize, "duration_ms", t.DurationMS, "took_ms", time.Since(start).Milliseconds())
		}
	}
}

// Scan queues every recent employee-day whose video is missing or stale.
func (s *Service) Scan(ctx context.Context) {
	now := time.Now().In(s.cfg.Location)
	today := now.Format(dayLayout)
	since := startOfDay(now.AddDate(0, 0, -s.cfg.Lookback)).Unix()
	cands, err := s.store.TimelapseCandidates(ctx, s.cfg.Location.String(), since)
	if err != nil {
		obs.Error("timelapse: scan failed", "err", err)
		return
	}
	for _, c := range cands {
		if s.needsBuild(c, today, now) {
			s.Enqueue(c.BusinessID, c.UserID, c.Day)
		}
	}
}

func (s *Service) needsBuild(c store.TimelapseCandidate, today string, now time.Time) bool {
	if c.ShotCount < s.cfg.MinShots {
		return false
	}
	t := c.Existing
	if t == nil {
		return true
	}
	if t.Status == "processing" && now.Sub(t.UpdatedAt) < time.Hour {
		return false // another build is under way (or crashed less than an hour ago)
	}
	if t.Status == "failed" || t.Status == "pending" || t.Status == "processing" {
		return t.Attempts < s.cfg.MaxAttempts
	}
	if c.ShotCount <= t.FrameCount {
		return false
	}
	if t.Error != nil && t.Attempts >= s.cfg.MaxAttempts {
		return false // refreshing keeps failing; the last good video stays
	}
	// Newer screenshots arrived. A finished day is rebuilt at once (late
	// sync); today waits until its video is TodayRefresh old.
	if c.Day == today {
		return t.BuiltAt == nil || now.Sub(*t.BuiltAt) >= s.cfg.TodayRefresh
	}
	return true
}

// Build encodes one employee-day and records the result.
func (s *Service) Build(ctx context.Context, businessID, userID, day string) (store.Timelapse, error) {
	d, err := parseDayIn(day, s.cfg.Location)
	if err != nil {
		return store.Timelapse{}, err
	}
	key, err := Key(businessID, userID, day)
	if err != nil {
		return store.Timelapse{}, err
	}
	from, to := d, d.AddDate(0, 0, 1)
	row, err := s.store.BeginTimelapse(ctx, businessID, userID, day, from, to)
	if err != nil {
		return store.Timelapse{}, err
	}
	hadVideo := row.BuiltAt != nil && row.StorageKey != nil

	res, err := s.encodeDay(ctx, businessID, userID, d, from, to, key)
	if err != nil {
		// Keep a previous video playable; only record why the refresh failed.
		_ = s.store.FailTimelapse(context.WithoutCancel(ctx), row.ID, trim(err.Error()), hadVideo)
		return row, err
	}
	if err := s.store.FinishTimelapse(ctx, row.ID, res); err != nil {
		return row, err
	}
	return s.store.TimelapseByID(ctx, row.ID)
}

func (s *Service) encodeDay(ctx context.Context, businessID, userID string, day, from, to time.Time, key string) (store.TimelapseResult, error) {
	rows, err := s.store.ScreenshotsForDay(ctx, businessID, userID, from.Unix(), to.Unix())
	if err != nil {
		return store.TimelapseResult{}, err
	}
	if len(rows) < s.cfg.MinShots {
		return store.TimelapseResult{}, fmt.Errorf("only %d screenshots", len(rows))
	}
	shots := make([]Shot, 0, len(rows))
	for _, r := range rows {
		p, err := s.shots.AbsPath(r.FilePath)
		if err != nil {
			continue
		}
		shots = append(shots, Shot{Ts: r.Ts, Path: p, DisplayID: r.DisplayID})
	}
	if len(shots) < s.cfg.MinShots {
		return store.TimelapseResult{}, fmt.Errorf("only %d readable screenshots", len(shots))
	}

	slides := Plan(shots, GapFor(typicalInterval(shots)), s.cfg.Location)
	first := time.Unix(shots[0].Ts, 0).In(s.cfg.Location)
	last := time.Unix(shots[len(shots)-1].Ts, 0).In(s.cfg.Location)
	name, ident, err := s.store.UserLabel(ctx, userID)
	if err != nil {
		return store.TimelapseResult{}, err
	}
	r, err := newRenderer(Card{
		Name: Latin(name, Latin(ident, "Employee")), Day: day, Shots: len(shots),
		First: first, Last: last, DayLen: [2]time.Time{first, last},
	})
	if err != nil {
		return store.TimelapseResult{}, err
	}

	if err := os.MkdirAll(s.tmpDir, 0o755); err != nil {
		return store.TimelapseResult{}, err
	}
	tmp := filepath.Join(s.tmpDir, fmt.Sprintf("%s-%s-%s.mp4", businessID, userID, day.Format(dayLayout)))
	defer os.Remove(tmp) // no-op after a successful Put moved it

	length, err := s.cfg.Encoder.Encode(ctx, slides, r, s.cfg.Timing, tmp)
	if err != nil {
		return store.TimelapseResult{}, err
	}
	size, sum, err := hashFile(tmp)
	if err != nil {
		return store.TimelapseResult{}, err
	}
	providerID, err := s.videos.Put(ctx, key, tmp)
	if err != nil {
		return store.TimelapseResult{}, err
	}
	// The time index comes from the very slides and timing just encoded.
	marks := s.cfg.Timing.Timeline(slides)
	timeline := make([]store.TimelineEntry, len(marks))
	for i, m := range marks {
		timeline[i] = store.TimelineEntry{TMs: m.TMs, Ts: m.Ts}
	}
	return store.TimelapseResult{
		FrameCount: len(shots), FirstShotAt: first, LastShotAt: last,
		DurationMS: length.Milliseconds(), ByteSize: size, Width: Width, Height: Height,
		SHA256: sum, StorageProvider: s.videos.Provider(), StorageKey: key, ProviderVideoID: providerID,
		Timeline: timeline,
	}, nil
}

// Expire deletes videos older than their business's screenshot retention.
func (s *Service) Expire(ctx context.Context) {
	list, err := s.store.ExpiredTimelapses(ctx)
	if err != nil {
		obs.Error("timelapse: list expired failed", "err", err)
		return
	}
	for _, t := range list {
		if t.StorageKey != nil {
			pid := ""
			if t.ProviderVideoID != nil {
				pid = *t.ProviderVideoID
			}
			if err := s.videos.Remove(ctx, *t.StorageKey, pid); err != nil {
				obs.Warn("timelapse: remove expired video failed", "id", t.ID, "err", err)
				continue
			}
		}
		if err := s.store.DeleteTimelapse(ctx, t.ID); err != nil {
			obs.Warn("timelapse: delete expired row failed", "id", t.ID, "err", err)
		}
	}
}

// Open returns the stored file for local playback.
func (s *Service) Open(t store.Timelapse) (*os.File, error) {
	if t.StorageKey == nil || t.BuiltAt == nil {
		return nil, os.ErrNotExist
	}
	if t.StorageProvider != s.videos.Provider() {
		return nil, ErrRemote
	}
	return s.videos.Open(*t.StorageKey)
}

// typicalInterval is the median pause between captures, used to tell a
// missed capture from real absence.
func typicalInterval(shots []Shot) time.Duration {
	if len(shots) < 2 {
		return 5 * time.Minute
	}
	gaps := make([]int64, 0, len(shots)-1)
	for i := 1; i < len(shots); i++ {
		if d := shots[i].Ts - shots[i-1].Ts; d > int64(sameMoment/time.Second) {
			gaps = append(gaps, d)
		}
	}
	if len(gaps) == 0 {
		return 5 * time.Minute
	}
	sort.Slice(gaps, func(i, j int) bool { return gaps[i] < gaps[j] })
	return time.Duration(gaps[len(gaps)/2]) * time.Second
}

const dayLayout = "2006-01-02"

func parseDay(day string) (time.Time, error) {
	t, err := time.Parse(dayLayout, day)
	if err != nil {
		return time.Time{}, errors.New("timelapse: day must be YYYY-MM-DD")
	}
	return t, nil
}

// parseDayIn returns local midnight of day in loc.
func parseDayIn(day string, loc *time.Location) (time.Time, error) {
	t, err := time.ParseInLocation(dayLayout, day, loc)
	if err != nil {
		return time.Time{}, errors.New("timelapse: day must be YYYY-MM-DD")
	}
	return t, nil
}

// ParseDay validates a YYYY-MM-DD day for handlers.
func ParseDay(day string) error { _, err := parseDay(day); return err }

func startOfDay(t time.Time) time.Time {
	y, m, d := t.Date()
	return time.Date(y, m, d, 0, 0, 0, 0, t.Location())
}

func hashFile(path string) (int64, string, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, "", err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return 0, "", err
	}
	return n, hex.EncodeToString(h.Sum(nil)), nil
}

func trim(s string) string {
	if len(s) > 500 {
		return s[:500]
	}
	return s
}
