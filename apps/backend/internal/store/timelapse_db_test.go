package store

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

func (f syncFixture) shot(t *testing.T, ts int64) {
	t.Helper()
	if err := f.store.UpsertScreenshot(f.ctx, f.userID, f.bizID, ScreenshotRow{
		ClientUUID: uuid.NewString(), DeviceID: f.deviceID, Ts: ts,
		FilePath: "screenshots/x.webp", ByteSize: 1, ClientUpdatedAt: ts,
	}); err != nil {
		t.Fatalf("upsert screenshot: %v", err)
	}
}

func TestTimelapseCandidatesCutDaysInTheConfiguredZone(t *testing.T) {
	f := newSyncFixture(t)
	cairo, _ := time.LoadLocation("Africa/Cairo")
	// 23:30 and 00:30 Cairo time are different Cairo days but the same UTC day.
	late := time.Date(2026, 12, 5, 23, 30, 0, 0, cairo).Unix()
	early := time.Date(2026, 12, 6, 0, 30, 0, 0, cairo).Unix()
	f.shot(t, late)
	f.shot(t, early)
	f.shot(t, early+300)

	got, err := f.store.TimelapseCandidates(f.ctx, "Africa/Cairo", late-3600)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].Day != "2026-12-05" || got[0].ShotCount != 1 ||
		got[1].Day != "2026-12-06" || got[1].ShotCount != 2 || got[1].Existing != nil {
		t.Fatalf("candidates = %+v", got)
	}

	start := time.Date(2026, 12, 6, 0, 0, 0, 0, cairo)
	shots, err := f.store.ScreenshotsForDay(f.ctx, f.bizID, f.userID, start.Unix(), start.AddDate(0, 0, 1).Unix())
	if err != nil || len(shots) != 2 || shots[0].Ts != early {
		t.Fatalf("day shots = %+v, %v", shots, err)
	}
}

func TestTimelapseLifecycleAndOwnerScope(t *testing.T) {
	f := newSyncFixture(t)
	cairo, _ := time.LoadLocation("Africa/Cairo")
	start := time.Date(2026, 12, 6, 0, 0, 0, 0, cairo)

	row, err := f.store.BeginTimelapse(f.ctx, f.bizID, f.userID, "2026-12-06", start, start.AddDate(0, 0, 1))
	if err != nil || row.Status != "processing" || row.Attempts != 1 {
		t.Fatalf("begin = %+v, %v", row, err)
	}
	again, err := f.store.BeginTimelapse(f.ctx, f.bizID, f.userID, "2026-12-06", start, start.AddDate(0, 0, 1))
	if err != nil || again.ID != row.ID || again.Attempts != 2 {
		t.Fatalf("second begin must claim the same row: %+v, %v", again, err)
	}

	if err := f.store.FinishTimelapse(f.ctx, row.ID, TimelapseResult{
		FrameCount: 2, FirstShotAt: start.Add(9 * time.Hour), LastShotAt: start.Add(17 * time.Hour),
		DurationMS: 4000, ByteSize: 1234, Width: 1280, Height: 720, SHA256: "ab",
		StorageProvider: "local", StorageKey: "timelapses/k.mp4",
	}); err != nil {
		t.Fatal(err)
	}
	// A failed refresh keeps the previous video playable.
	if err := f.store.FailTimelapse(f.ctx, row.ID, "boom", true); err != nil {
		t.Fatal(err)
	}
	ready, err := f.store.TimelapseForOwner(f.ctx, f.userID, row.ID)
	if err != nil || ready.Status != "ready" || ready.StorageKey == nil || ready.Error == nil || ready.Attempts != 0 {
		t.Fatalf("after failed refresh = %+v, %v", ready, err)
	}

	list, err := f.store.TimelapsesReport(f.ctx, f.userID, f.userID, start.Add(12*time.Hour).Unix(), start.Add(13*time.Hour).Unix())
	if err != nil || len(list) != 1 || list[0].Day != "2026-12-06" {
		t.Fatalf("report = %+v, %v", list, err)
	}

	intruder := mustUser(t, f.ctx, f.store, "intruder@example.com", "")
	if _, err := f.store.TimelapseForOwner(f.ctx, intruder.ID, row.ID); err != ErrNotFound {
		t.Fatalf("intruder read = %v, want ErrNotFound", err)
	}
	if list, _ := f.store.TimelapsesReport(f.ctx, f.userID, intruder.ID, 0, start.AddDate(0, 0, 2).Unix()); len(list) != 0 {
		t.Fatalf("intruder listed %d videos", len(list))
	}
}
