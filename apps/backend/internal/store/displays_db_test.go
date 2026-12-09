package store

import (
	"testing"

	"github.com/google/uuid"
)

func display(clientUUID string, index int, app string, ts int64, duration int) DisplayRow {
	title := app + " window"
	return DisplayRow{
		ClientUUID: clientUUID, Ts: ts, DurationS: duration, DisplayIndex: index,
		IsPrimary: index == 0, AppName: app, WindowTitle: &title, ClientUpdatedAt: 1,
	}
}

func (f syncFixture) syncDisplays(t *testing.T, deviceID string, rows ...DisplayRow) SyncResult {
	t.Helper()
	res, err := f.store.SyncBatch(f.ctx, f.userID, f.bizID, deviceID, nil, nil, nil, nil, nil, nil, nil, rows...)
	if err != nil {
		t.Fatalf("sync displays: %v", err)
	}
	return res
}

// The agent extends a stretch in place and re-sends it: the row is upserted, not
// duplicated, and the longer duration wins.
func TestDisplaySamplesUpsertAndReport(t *testing.T) {
	f := newSyncFixture(t)
	zoom := uuid.NewString()
	f.syncDisplays(t, f.deviceID,
		display(uuid.NewString(), 0, "Code", testBase, 60),
		display(zoom, 1, "zoom.us", testBase, 60))
	f.syncDisplays(t, f.deviceID, display(zoom, 1, "zoom.us", testBase, 1800))

	if got := f.count(t, "display_samples"); got != 2 {
		t.Fatalf("display_samples = %d, want 2 after re-sending an extended row", got)
	}

	got, err := f.store.DisplayReport(f.ctx, f.userID, f.userID, testBase, testBase+3600)
	if err != nil {
		t.Fatalf("report: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("samples = %d, want 2", len(got))
	}
	if got[0].DisplayIndex != 0 || !got[0].IsPrimary || got[0].AppName != "Code" {
		t.Errorf("first sample = %+v, want the primary display's Code", got[0])
	}
	if got[1].DisplayIndex != 1 || got[1].IsPrimary || got[1].DurationS != 1800 || got[1].DeviceID != f.deviceID {
		t.Errorf("second sample = %+v, want zoom.us on display 1 for 1800 s", got[1])
	}
	if got[1].WindowTitle == nil || *got[1].WindowTitle != "zoom.us window" {
		t.Errorf("window title = %v", got[1].WindowTitle)
	}
}

// Another owner cannot read the samples.
func TestDisplayReportIsOwnerScoped(t *testing.T) {
	f := newSyncFixture(t)
	f.syncDisplays(t, f.deviceID, display(uuid.NewString(), 1, "Claude", testBase, 60))
	other := mustUser(t, f.ctx, f.store, "other@example.com", "")

	got, err := f.store.DisplayReport(f.ctx, f.userID, other.ID, testBase, testBase+3600)
	if err != nil {
		t.Fatalf("report: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("another owner saw %d samples", len(got))
	}
}

// Display samples follow the same monitoring switch as every other row kind.
func TestDisplaySamplesDroppedWhenMonitoringDisabled(t *testing.T) {
	f := newSyncFixture(t)
	id := registerDevice(t, f)
	if _, err := f.store.SetDeviceMonitoring(f.ctx, f.userID, id, false); err != nil {
		t.Fatalf("disable: %v", err)
	}
	res := f.syncDisplays(t, id, display(uuid.NewString(), 1, "Zoom", testBase, 60))
	if res.MonitoringEnabled || res.Dropped != 1 {
		t.Fatalf("result = %+v, want dropped=1 with monitoring off", res)
	}
	if got := f.count(t, "display_samples"); got != 0 {
		t.Fatalf("display_samples = %d, want 0", got)
	}
}
