package store

import (
	"testing"

	"github.com/google/uuid"
)

func background(clientUUID, kind, process string, ts int64, duration int, cpu float64) BackgroundRow {
	return BackgroundRow{
		ClientUUID: clientUUID, Ts: ts, DurationS: duration, Kind: kind, Process: process,
		CPUPct: cpu, ClientUpdatedAt: 1,
	}
}

func (f syncFixture) syncBackground(t *testing.T, userID, deviceID string, rows ...BackgroundRow) SyncResult {
	t.Helper()
	res, err := f.store.SyncBatchWith(f.ctx, userID, f.bizID, deviceID, nil, nil, nil, nil, nil, nil, nil,
		SyncExtras{Background: rows})
	if err != nil {
		t.Fatalf("sync background: %v", err)
	}
	return res
}

// The agent extends a stretch in place and re-sends it: the row is upserted, not
// duplicated, and the longer duration and new mean CPU win.
func TestBackgroundSamplesUpsertAndReport(t *testing.T) {
	f := newSyncFixture(t)
	claude := uuid.NewString()
	f.syncBackground(t, f.userID, f.deviceID,
		background(claude, "ai_agent", "Claude Code", testBase, 30, 4),
		background(uuid.NewString(), "dev", "Rust build", testBase+60, 30, 180))
	f.syncBackground(t, f.userID, f.deviceID, background(claude, "ai_agent", "Claude Code", testBase, 900, 6.5))

	if got := f.count(t, "background_samples"); got != 2 {
		t.Fatalf("background_samples = %d, want 2 after re-sending an extended row", got)
	}
	got, err := f.store.BackgroundReport(f.ctx, f.userID, f.userID, testBase, testBase+3600)
	if err != nil {
		t.Fatalf("report: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("samples = %d, want 2", len(got))
	}
	if got[0].Process != "Claude Code" || got[0].Kind != "ai_agent" || got[0].DurationS != 900 ||
		got[0].CPUPct != 6.5 || got[0].DeviceID != f.deviceID {
		t.Errorf("first sample = %+v, want Claude Code for 900 s at 6.5 %%", got[0])
	}
	if got[1].Process != "Rust build" || got[1].Kind != "dev" || got[1].CPUPct != 180 {
		t.Errorf("second sample = %+v", got[1])
	}
}

// Another owner cannot read the samples.
func TestBackgroundReportIsOwnerScoped(t *testing.T) {
	f := newSyncFixture(t)
	f.syncBackground(t, f.userID, f.deviceID, background(uuid.NewString(), "call", "Zoom call", testBase, 60, 20))
	other := mustUser(t, f.ctx, f.store, "other-bg@example.com", "")

	got, err := f.store.BackgroundReport(f.ctx, f.userID, other.ID, testBase, testBase+3600)
	if err != nil {
		t.Fatalf("report: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("another owner saw %d samples", len(got))
	}
}

// Background samples follow the same monitoring switch as every other row kind.
func TestBackgroundSamplesDroppedWhenMonitoringDisabled(t *testing.T) {
	f := newSyncFixture(t)
	id := registerDevice(t, f)
	if _, err := f.store.SetDeviceMonitoring(f.ctx, f.userID, id, false); err != nil {
		t.Fatalf("disable: %v", err)
	}
	res := f.syncBackground(t, f.userID, id, background(uuid.NewString(), "render", "FFmpeg", testBase, 30, 90))
	if res.MonitoringEnabled || res.Dropped != 1 {
		t.Fatalf("result = %+v, want dropped=1 with monitoring off", res)
	}
	if got := f.count(t, "background_samples"); got != 0 {
		t.Fatalf("background_samples = %d, want 0", got)
	}
}

// A client_uuid owned by one user cannot be rewritten by another user's batch.
func TestBackgroundSampleClientUUIDIsNotTakenOverByAnotherUser(t *testing.T) {
	f := newSyncFixture(t)
	shared := uuid.NewString()
	f.syncBackground(t, f.userID, f.deviceID, background(shared, "ai_agent", "Codex", testBase, 60, 5))

	// The store trusts its caller for membership (the handler checks it), so the
	// guard under test is the upsert's own user check.
	intruder := mustUser(t, f.ctx, f.store, "intruder-bg@example.com", "")
	f.syncBackground(t, intruder.ID, uuid.NewString(), background(shared, "dev", "Git", testBase, 3600, 50))

	got, err := f.store.BackgroundReport(f.ctx, f.userID, f.userID, testBase, testBase+7200)
	if err != nil {
		t.Fatalf("report: %v", err)
	}
	if len(got) != 1 || got[0].Process != "Codex" || got[0].DurationS != 60 {
		t.Fatalf("samples = %+v, want the original Codex row untouched", got)
	}
}
