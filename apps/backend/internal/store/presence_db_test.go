package store

import (
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestPresenceLifecycle(t *testing.T) {
	s, ctx := newStore(t)
	owner := mustUser(t, ctx, s, "presence-owner@example.com", "")
	business, err := s.CreateBusiness(ctx, owner.ID, "Presence Co", "team")
	if err != nil {
		t.Fatalf("create business: %v", err)
	}
	employee := mustUser(t, ctx, s, "presence-employee@example.com", "")
	if _, err := s.pool.Exec(ctx,
		`INSERT INTO memberships (user_id,business_id,role) VALUES ($1,$2,'employee')`,
		employee.ID, business.ID,
	); err != nil {
		t.Fatalf("add employee: %v", err)
	}

	deviceID := uuid.NewString()
	app, title := "Google Chrome", "BiBoTracking — admin"
	resources := &ResourceSnapshot{
		CPUPct: 23.5, MemoryUsedBytes: 4_000, MemoryTotalBytes: 8_000,
		DiskUsedBytes: 20_000, DiskTotalBytes: 100_000,
		NetworkRxBPS: 5_000, NetworkTxBPS: 800,
	}
	enabled, err := s.UpdatePresence(
		ctx, employee.ID, business.ID, deviceID, "active", &app, &title, 1234, resources,
	)
	if err != nil {
		t.Fatalf("update presence: %v", err)
	}
	if !enabled {
		t.Fatal("new device unexpectedly disabled")
	}

	presence, err := s.PresenceForOwner(ctx, owner.ID, employee.ID)
	if err != nil {
		t.Fatalf("read presence: %v", err)
	}
	if presence.State != "active" || presence.App == nil || *presence.App != app {
		t.Fatalf("presence = %#v", presence)
	}
	if presence.Since == nil || *presence.Since != 1234 || presence.SeenAt == nil || presence.SessionStartedAt == nil {
		t.Fatalf("timestamps = %#v", presence)
	}
	firstSessionStart := *presence.SessionStartedAt
	if presence.Resources == nil || presence.Resources.CPUPct != 23.5 ||
		presence.Resources.NetworkRxBPS != 5_000 || presence.Resources.SeenAt == nil {
		t.Fatalf("resources = %#v", presence.Resources)
	}

	dayStart := time.Now().UTC().Truncate(24 * time.Hour).Unix()
	roster, err := s.Roster(ctx, business.ID, dayStart, dayStart+86400)
	if err != nil {
		t.Fatalf("roster with live presence: %v", err)
	}
	var live *RosterEntry
	for index := range roster {
		if roster[index].ID == employee.ID {
			live = &roster[index]
			break
		}
	}
	if live == nil || live.DeviceID == nil || *live.DeviceID != deviceID ||
		live.PresenceState != "active" || live.CurrentApp == nil || *live.CurrentApp != app ||
		live.SessionStartedAt == nil {
		t.Fatalf("roster live row = %#v", live)
	}

	// Repeating the same signal refreshes seen_at without resetting "since".
	if _, err := s.UpdatePresence(
		ctx, employee.ID, business.ID, deviceID, "active", &app, &title, 9999, resources,
	); err != nil {
		t.Fatalf("refresh presence: %v", err)
	}
	presence, err = s.PresenceForOwner(ctx, owner.ID, employee.ID)
	if err != nil {
		t.Fatalf("read refreshed presence: %v", err)
	}
	if presence.Since == nil || *presence.Since != 1234 || presence.SessionStartedAt == nil ||
		*presence.SessionStartedAt != firstSessionStart {
		t.Fatalf("same signal reset since: %#v", presence.Since)
	}

	request, err := s.RequestLiveCapture(ctx, owner.ID, deviceID)
	if err != nil || request.DeviceID != deviceID {
		t.Fatalf("request live capture = %#v, %v", request, err)
	}
	requested, err := s.ConsumeLiveCaptureRequest(ctx, employee.ID, business.ID, deviceID)
	if err != nil || !requested {
		t.Fatalf("consume first live capture = %v, %v", requested, err)
	}
	requested, err = s.ConsumeLiveCaptureRequest(ctx, employee.ID, business.ID, deviceID)
	if err != nil || requested {
		t.Fatalf("consume live capture twice = %v, %v", requested, err)
	}

	intruder := mustUser(t, ctx, s, "capture-intruder@example.com", "")
	if _, err := s.RequestLiveCapture(ctx, intruder.ID, deviceID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-tenant capture request err = %v, want not found", err)
	}
}

func TestPresencePrivacyAndOfflineBoundary(t *testing.T) {
	s, ctx := newStore(t)
	owner := mustUser(t, ctx, s, "privacy-owner@example.com", "")
	business, err := s.CreateBusiness(ctx, owner.ID, "Privacy Co", "team")
	if err != nil {
		t.Fatalf("create business: %v", err)
	}
	employee := mustUser(t, ctx, s, "privacy-employee@example.com", "")
	if _, err := s.pool.Exec(ctx,
		`INSERT INTO memberships (user_id,business_id,role) VALUES ($1,$2,'employee')`,
		employee.ID, business.ID,
	); err != nil {
		t.Fatalf("add employee: %v", err)
	}
	deviceID := uuid.NewString()
	app := "Private App"
	resources := &ResourceSnapshot{
		CPUPct: 12, MemoryUsedBytes: 1_000, MemoryTotalBytes: 2_000,
		DiskUsedBytes: 4_000, DiskTotalBytes: 8_000,
		NetworkRxBPS: 600, NetworkTxBPS: 100,
	}
	if _, err := s.UpdatePresence(ctx, employee.ID, business.ID, deviceID, "active", &app, nil, 100, resources); err != nil {
		t.Fatalf("seed presence: %v", err)
	}
	if _, err := s.SetDeviceMonitoring(ctx, owner.ID, deviceID, false); err != nil {
		t.Fatalf("disable monitoring: %v", err)
	}
	presence, err := s.PresenceForOwner(ctx, owner.ID, employee.ID)
	if err != nil {
		t.Fatalf("read immediately paused presence: %v", err)
	}
	if presence.State != "online" || presence.App != nil || presence.Resources != nil {
		t.Fatalf("disabling did not immediately clear live data: %#v", presence)
	}
	enabled, err := s.UpdatePresence(ctx, employee.ID, business.ID, deviceID, "active", &app, nil, 200, nil)
	if err != nil {
		t.Fatalf("paused heartbeat: %v", err)
	}
	if enabled {
		t.Fatal("disabled device reported enabled")
	}
	presence, err = s.PresenceForOwner(ctx, owner.ID, employee.ID)
	if err != nil {
		t.Fatalf("read paused presence: %v", err)
	}
	if presence.State != "online" || presence.App != nil || presence.Resources != nil {
		t.Fatalf("paused device leaked app: %#v", presence)
	}

	if _, err := s.pool.Exec(ctx,
		`UPDATE devices SET presence_seen_at = now() - interval '2 minutes' WHERE id=$1`,
		deviceID,
	); err != nil {
		t.Fatalf("age heartbeat: %v", err)
	}
	presence, err = s.PresenceForOwner(ctx, owner.ID, employee.ID)
	if err != nil {
		t.Fatalf("read stale presence: %v", err)
	}
	if presence.State != "offline" || presence.App != nil || presence.WindowTitle != nil {
		t.Fatalf("stale heartbeat presented as live: %#v", presence)
	}
}

func TestPresenceRejectsForeignOwnerAndDeviceClaim(t *testing.T) {
	s, ctx := newStore(t)
	owner := mustUser(t, ctx, s, "one@example.com", "")
	business, _ := s.CreateBusiness(ctx, owner.ID, "One", "team")
	employee := mustUser(t, ctx, s, "worker@example.com", "")
	_, _ = s.pool.Exec(ctx,
		`INSERT INTO memberships (user_id,business_id,role) VALUES ($1,$2,'employee')`,
		employee.ID, business.ID,
	)
	deviceID := uuid.NewString()
	if _, err := s.UpdatePresence(ctx, employee.ID, business.ID, deviceID, "active", nil, nil, 1, nil); err != nil {
		t.Fatalf("seed presence: %v", err)
	}

	stranger := mustUser(t, ctx, s, "stranger-presence@example.com", "")
	otherBusiness, _ := s.CreateBusiness(ctx, stranger.ID, "Other", "team")
	if _, err := s.PresenceForOwner(ctx, stranger.ID, employee.ID); !errors.Is(err, ErrForbidden) {
		t.Fatalf("foreign read err = %v, want forbidden", err)
	}
	if _, err := s.UpdatePresence(ctx, stranger.ID, otherBusiness.ID, deviceID, "active", nil, nil, 2, nil); !errors.Is(err, ErrForbidden) {
		t.Fatalf("device claim err = %v, want forbidden", err)
	}
}

func TestWidgetStateIsKeptPerDevice(t *testing.T) {
	s, ctx := newStore(t)
	owner := mustUser(t, ctx, s, "widget-state@example.com", "")
	stranger := mustUser(t, ctx, s, "widget-stranger@example.com", "")
	business, err := s.CreateBusiness(ctx, owner.ID, "Widget Co", "team")
	if err != nil {
		t.Fatal(err)
	}
	device := uuid.NewString()
	if _, err := s.UpdatePresence(ctx, owner.ID, business.ID, device, "online", nil, nil, 1, nil); err != nil {
		t.Fatal(err)
	}
	state := func() *string {
		t.Helper()
		devices, err := s.ListDevices(ctx, owner.ID, business.ID, false)
		if err != nil || len(devices) != 1 {
			t.Fatalf("devices: %v %v", devices, err)
		}
		return devices[0].WidgetState
	}
	if state() != nil {
		t.Fatal("a device that never reported has a state")
	}
	for _, step := range []struct{ user, state, want string }{
		{owner.ID, "hidden", "hidden"}, {stranger.ID, "shown", "hidden"}, {owner.ID, "shown", "shown"},
	} {
		if err := s.SetWidgetState(ctx, step.user, device, step.state); err != nil {
			t.Fatal(err)
		}
		if got := state(); got == nil || *got != step.want {
			t.Fatalf("after %+v: %v", step, got)
		}
	}
}
