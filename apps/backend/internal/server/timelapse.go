package server

import (
	"context"
	"path/filepath"
	"time"
	_ "time/tzdata" // the Alpine image ships no zoneinfo

	"ctracking/backend/internal/config"
	"ctracking/backend/internal/filestore"
	"ctracking/backend/internal/obs"
	"ctracking/backend/internal/store"
	"ctracking/backend/internal/timelapse"
)

// newTimelapseService starts the daily video job when the deployment collects
// screenshots and allows videos. It returns nil when videos are off, which the
// handler reports as disabled.
func newTimelapseService(ctx context.Context, cfg *config.Config, st *store.Store, files *filestore.Store) *timelapse.Service {
	if !cfg.TimelapseEnabled || !cfg.LegacyStillCaptureEnabled {
		return nil
	}
	loc, err := time.LoadLocation(cfg.TimelapseTimeZone)
	if err != nil {
		obs.Warn("timelapse: unknown TIMELAPSE_TZ; using UTC", "tz", cfg.TimelapseTimeZone, "err", err)
		loc = time.UTC
	}
	tc := timelapse.DefaultConfig(loc)
	tc.Encoder.FFmpeg = cfg.FFmpegPath
	videos := timelapse.LocalStore{Root: cfg.StorageDir}
	svc := timelapse.New(tc, st, files, videos, filepath.Join(cfg.StorageDir, "timelapses", ".tmp"))
	svc.Start(ctx)
	return svc
}
