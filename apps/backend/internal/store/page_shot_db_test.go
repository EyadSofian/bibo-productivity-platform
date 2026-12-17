package store

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

func strp(s string) *string { return &s }

// pageShot stores a page screenshot for the fixture user in businessID.
func (f syncFixture) pageShot(t *testing.T, businessID string, ts int64, url string) string {
	t.Helper()
	id := uuid.NewString()
	if err := f.store.UpsertScreenshot(f.ctx, f.userID, businessID, ScreenshotRow{
		ClientUUID: id, DeviceID: f.deviceID, Ts: ts, FilePath: "screenshots/p.webp",
		ByteSize: 1, ClientUpdatedAt: ts, Trigger: ScreenshotTriggerPage,
		PageURL: strp(url), PageTitle: strp("Title"),
	}); err != nil {
		t.Fatalf("upsert page shot: %v", err)
	}
	return id
}

func TestBrowserReportAttachesClosestPageShot(t *testing.T) {
	f := newSyncFixture(t)
	const base = int64(1_700_000_000)
	const url = "https://example.com/a"
	f.sync(t, nil, nil, []BrowserRow{
		{ClientUUID: uuid.NewString(), Ts: base, URL: url, DurationS: 60, ClientUpdatedAt: base},
		{ClientUUID: uuid.NewString(), Ts: base + 1000, URL: "https://example.com/none", DurationS: 30, ClientUpdatedAt: base},
		{ClientUUID: uuid.NewString(), Ts: base + 5000, URL: url, DurationS: 10, ClientUpdatedAt: base},
	})

	far := f.pageShot(t, f.bizID, base+150, url) // inside the window (60 + 120), farther
	best := f.pageShot(t, f.bizID, base+4, url)  // closest to the visit start
	f.pageShot(t, f.bizID, base+3, url+"?x=1")   // different URL: never matches
	f.pageShot(t, f.bizID, base+5000+131, url)   // just past visit 3's window (10 + 120)
	f.shot(t, base+5000)                         // an interval shot never matches

	anotherDevice := f
	anotherDevice.deviceID = uuid.NewString()
	anotherDevice.pageShot(t, f.bizID, base, url)

	// The same user's page shot in a business this owner does not own must
	// never be attached, even at the exact moment and URL.
	other := mustUser(t, f.ctx, f.store, "other-owner@example.com", "")
	otherBiz, err := f.store.CreateBusiness(f.ctx, other.ID, "Other", "team")
	if err != nil {
		t.Fatal(err)
	}
	f.pageShot(t, otherBiz.ID, base+5000, url)

	visits, err := f.store.BrowserReport(f.ctx, f.userID, f.userID, base-10, base+10000)
	if err != nil {
		t.Fatal(err)
	}
	if len(visits) != 3 {
		t.Fatalf("visits = %+v", visits)
	}
	// Most recent first.
	if visits[0].ShotID != nil {
		t.Errorf("visit 3 got shot %s; the only candidates are out of window or another business", *visits[0].ShotID)
	}
	if visits[1].ShotID != nil {
		t.Errorf("visit without a page shot got %s", *visits[1].ShotID)
	}
	if visits[2].ShotID == nil || *visits[2].ShotID != best {
		t.Errorf("visit 1 shot = %v, want %s (not %s)", visits[2].ShotID, best, far)
	}
}

func TestScreenshotsReportCarriesTriggerAndPage(t *testing.T) {
	f := newSyncFixture(t)
	const base = int64(1_700_000_000)
	f.shot(t, base)
	f.pageShot(t, f.bizID, base+10, "https://example.com/p")
	// Page metadata on an interval shot is not stored.
	if err := f.store.UpsertScreenshot(f.ctx, f.userID, f.bizID, ScreenshotRow{
		ClientUUID: uuid.NewString(), DeviceID: f.deviceID, Ts: base + 20, FilePath: "screenshots/i.webp",
		ByteSize: 1, ClientUpdatedAt: base, Trigger: ScreenshotTriggerInterval, PageURL: strp("https://x.test/"),
	}); err != nil {
		t.Fatal(err)
	}

	anotherDevice := f
	anotherDevice.deviceID = uuid.NewString()
	anotherDevice.pageShot(t, f.bizID, base+30, "https://elsewhere.test/")

	got, err := f.store.ScreenshotsReport(f.ctx, f.userID, f.userID, f.deviceID, base-1, base+100, 10, 0)
	if err != nil || len(got) != 3 {
		t.Fatalf("report = %+v, %v", got, err)
	}
	if got[0].Trigger != "interval" || got[0].PageURL != nil {
		t.Errorf("interval shot = %+v", got[0])
	}
	if got[1].Trigger != "page" || got[1].PageURL == nil || *got[1].PageURL != "https://example.com/p" ||
		got[1].PageTitle == nil || *got[1].PageTitle != "Title" {
		t.Errorf("page shot = %+v", got[1])
	}
	if got[2].Trigger != "interval" || got[2].PageURL != nil || got[2].PageTitle != nil {
		t.Errorf("legacy shot = %+v", got[2])
	}
}

func TestTimelapseIgnoresPageShotsAndStoresTimeline(t *testing.T) {
	f := newSyncFixture(t)
	cairo, _ := time.LoadLocation("Africa/Cairo")
	start := time.Date(2026, 12, 6, 0, 0, 0, 0, cairo)
	nine := start.Add(9 * time.Hour).Unix()
	f.shot(t, nine)
	f.shot(t, nine+300)
	f.pageShot(t, f.bizID, nine+30, "https://example.com/")
	f.pageShot(t, f.bizID, nine+60, "https://example.com/b")

	cands, err := f.store.TimelapseCandidates(f.ctx, "Africa/Cairo", start.Unix())
	if err != nil || len(cands) != 1 || cands[0].ShotCount != 2 {
		t.Fatalf("candidates = %+v, %v (page shots must not count)", cands, err)
	}
	shots, err := f.store.ScreenshotsForDay(f.ctx, f.bizID, f.userID, start.Unix(), start.AddDate(0, 0, 1).Unix())
	if err != nil || len(shots) != 2 || shots[0].Ts != nine || shots[1].Ts != nine+300 {
		t.Fatalf("day shots = %+v, %v", shots, err)
	}

	row, err := f.store.BeginTimelapse(f.ctx, f.bizID, f.userID, "2026-12-06", start, start.AddDate(0, 0, 1))
	if err != nil {
		t.Fatal(err)
	}
	if row.Timeline != nil {
		t.Fatalf("new row timeline = %+v, want nil", row.Timeline)
	}
	want := []TimelineEntry{{TMs: 1800, Ts: nine}, {TMs: 3300, Ts: nine + 300}}
	if err := f.store.FinishTimelapse(f.ctx, row.ID, TimelapseResult{
		FrameCount: 2, FirstShotAt: time.Unix(nine, 0), LastShotAt: time.Unix(nine+300, 0),
		DurationMS: 4500, ByteSize: 1, Width: 1280, Height: 720, SHA256: "ab",
		StorageProvider: "local", StorageKey: "timelapses/k.mp4", Timeline: want,
	}); err != nil {
		t.Fatal(err)
	}
	list, err := f.store.TimelapsesReport(f.ctx, f.userID, f.userID, start.Unix(), start.AddDate(0, 0, 1).Unix())
	if err != nil || len(list) != 1 || len(list[0].Timeline) != 2 ||
		list[0].Timeline[0] != want[0] || list[0].Timeline[1] != want[1] {
		t.Fatalf("report = %+v, %v", list, err)
	}
}
