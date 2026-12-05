package handlers

import (
	"testing"
	"time"
)

func TestRetentionBackoffGrowsAndCaps(t *testing.T) {
	cases := map[int]time.Duration{1: time.Minute, 2: 2 * time.Minute, 4: 8 * time.Minute, 20: 6 * time.Hour}
	for failures, want := range cases {
		if got := retentionBackoffDelay(failures); got != want {
			t.Fatalf("failures=%d: got %s want %s", failures, got, want)
		}
	}
}

func TestFailingDeletionsLeaveTheQueueAndLogSparingly(t *testing.T) {
	h := &MediaHandler{}
	now := time.Now()
	logged := 0
	for i := 0; i < 8; i++ {
		if _, report := h.noteRetentionFailure("a", now); report {
			logged++
		}
	}
	if logged != 4 { // failures 1, 2, 4, 8
		t.Fatalf("expected 4 log lines for 8 failures, got %d", logged)
	}
	if skip := h.retentionSkipList(now); len(skip) != 1 || skip[0] != "a" {
		t.Fatalf("backing-off asset must be skipped, got %v", skip)
	}
	if skip := h.retentionSkipList(now.Add(7 * time.Hour)); len(skip) != 0 {
		t.Fatalf("asset must be retried after its backoff, got %v", skip)
	}
	h.clearRetentionFailure("a")
	if skip := h.retentionSkipList(now); len(skip) != 0 {
		t.Fatalf("cleared asset must not be skipped, got %v", skip)
	}
}

func TestCaptureHealthSlugsRejectFreeText(t *testing.T) {
	if got := healthSlug("connection_failed:signal_unreachable"); got != "connection_failed:signal_unreachable" {
		t.Fatalf("slug rejected: %q", got)
	}
	for _, bad := range []string{"https://example.com/a b", "Window Title", "<script>"} {
		if got := healthSlug(bad); got != "invalid" {
			t.Fatalf("free text %q must not be logged, got %q", bad, got)
		}
	}
}

func TestCaptureHealthLogsOnChangeOnly(t *testing.T) {
	h := NewPresenceHandler(nil)
	health := &captureHealth{URLReader: "ok", URLsEnabled: true}
	h.logCaptureHealth("d", health)
	first := h.lastHealth["d"]
	h.logCaptureHealth("d", health)
	if h.lastHealth["d"].at != first.at {
		t.Fatal("an unchanged report must not be logged again within 15 minutes")
	}
	health.URLMiss = "no_address_bar"
	h.logCaptureHealth("d", health)
	if h.lastHealth["d"].signature == first.signature {
		t.Fatal("a changed report must be logged")
	}
}
