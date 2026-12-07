package timelapse

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"
)

// VideoStore keeps finished videos. The local store writes to the Railway
// volume; a Bunny Stream store will implement the same interface, so moving
// storage is a configuration change, not a pipeline change.
type VideoStore interface {
	// Provider names the store in daily_timelapses.storage_provider.
	Provider() string
	// Put moves the finished file at src into the store and returns its key
	// and, for hosted stores, the provider's video id.
	Put(ctx context.Context, key, src string) (providerID string, err error)
	// Open returns a reader for local playback, or ErrRemote when the video is
	// played from the provider instead.
	Open(key string) (*os.File, error)
	Remove(ctx context.Context, key, providerID string) error
}

// ErrRemote means the video is not served from this server.
var ErrRemote = errors.New("timelapse: video is hosted by the provider")

// Key is the storage key for an employee-day:
//
//	timelapses/<business_id>/<user_id>/<yyyy-mm-dd>.mp4
//
// Every component is a validated UUID or a parsed date, never client text.
func Key(businessID, userID, day string) (string, error) {
	for _, id := range []string{businessID, userID} {
		if _, err := uuid.Parse(id); err != nil {
			return "", errors.New("timelapse: id is not a uuid")
		}
	}
	if _, err := parseDay(day); err != nil {
		return "", err
	}
	return filepath.Join("timelapses", businessID, userID, day+".mp4"), nil
}

// LocalStore keeps videos under STORAGE_DIR.
type LocalStore struct{ Root string }

func (LocalStore) Provider() string { return "local" }

func (s LocalStore) abs(key string) (string, error) {
	abs := filepath.Join(s.Root, filepath.Clean("/"+key))
	root := filepath.Clean(s.Root) + string(os.PathSeparator)
	if !strings.HasPrefix(abs, root) {
		return "", errors.New("timelapse: key escapes storage root")
	}
	return abs, nil
}

// Put renames src into place, so a reader never sees a half-written file and
// a rebuilt day replaces the old video atomically.
func (s LocalStore) Put(_ context.Context, key, src string) (string, error) {
	dst, err := s.abs(key)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return "", err
	}
	if err := os.Rename(src, dst); err != nil {
		return "", err
	}
	return "", nil
}

func (s LocalStore) Open(key string) (*os.File, error) {
	p, err := s.abs(key)
	if err != nil {
		return nil, err
	}
	return os.Open(p)
}

func (s LocalStore) Remove(_ context.Context, key, _ string) error {
	p, err := s.abs(key)
	if err != nil {
		return err
	}
	if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
